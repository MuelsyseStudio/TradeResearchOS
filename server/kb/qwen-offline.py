"""Local Qwen worker. Only the pinned safetensors directory is accepted."""
import hashlib
import json
import os
from pathlib import Path
import sys
import time

os.environ.update(USE_HUB_KERNELS="0", HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                  HF_HUB_DISABLE_TELEMETRY="1", TOKENIZERS_PARALLELISM="false")


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def verify(directory):
    meta = json.loads(Path(__file__).with_suffix(".json").read_text("utf8"))
    expected = meta["files"]
    if not directory.is_dir() or set(f.name for f in directory.iterdir()) != set(expected):
        raise ValueError("Unexpected or missing cache files")
    for name, sha in expected.items():
        file = directory / name
        if not file.is_file() or file.is_symlink():
            raise ValueError("Missing file")
        with file.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != sha:
                raise ValueError("Local model hash mismatch")
    return meta["revision"]


def serve():
    directory = Path(os.environ["SRW_KB_QWEN_CACHE"])
    revision = verify(directory)
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer
    if not torch.cuda.is_available() or torch.cuda.mem_get_info()[0] < 11 * 1024**3:
        raise RuntimeError("Insufficient available GPU memory")
    torch.manual_seed(43)
    tokenizer = AutoTokenizer.from_pretrained(directory, local_files_only=True, trust_remote_code=False,
                                               padding_side="left")
    model = AutoModelForCausalLM.from_pretrained(
        directory, device_map={"": "cuda"}, dtype=torch.bfloat16,
        local_files_only=True, trust_remote_code=False, use_safetensors=True,
        use_kernels=False, attn_implementation="sdpa").eval()
    for line in sys.stdin:
        data = json.loads(line)
        messages = [{"role": role, "content": data[role].replace("<|", "＜|")} for role in ("system", "user")]
        prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        seq = tokenizer(prompt, return_tensors="pt", add_special_tokens=False).input_ids.to("cuda")
        if seq.shape[1] > 24576:
            raise ValueError("Prompt too long")
        torch.cuda.synchronize()
        start = time.perf_counter()
        past = None
        for index in range(0, seq.shape[1], 384):
            out = model(input_ids=seq[:, index:index+384], past_key_values=past, use_cache=True, logits_to_keep=1)
            past = out.past_key_values
        generated = []
        for _ in range(176):
            token = out.logits[:, -1].argmax(-1, keepdim=True)
            value = token.item()
            if value in {tokenizer.eos_token_id, 151643, 151645}:
                break
            generated.append(value)
            out = model(input_ids=token, past_key_values=past, use_cache=True, logits_to_keep=1)
            past = out.past_key_values
        torch.cuda.synchronize()
        elapsed = round((time.perf_counter() - start) * 1000)
        print(json.dumps(dict(answer=tokenizer.decode(generated, skip_special_tokens=True),
                              latencyMs=elapsed, inTokens=seq.shape[1], outTokens=len(generated),
                              revision=revision, promptHash=digest(prompt),
                              inputHash=digest(data["system"]+"\n"+data["user"])), ensure_ascii=False), flush=True)
        del out, past


if __name__ == "__main__":
    # Keep cache verification free of third-party imports when running verify-only.
    if sys.argv[1:] == ["--verify"]:
        print(verify(Path(os.environ["SRW_KB_QWEN_CACHE"])))
    else:
        import torch
        with torch.inference_mode():
            serve()
