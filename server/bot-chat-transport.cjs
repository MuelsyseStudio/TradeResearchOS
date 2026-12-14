'use strict';

// The browser opts in for chat only. Keep the initial response and the
// following chunks alive without publishing even one byte of the draft.
// A normal short response and the legacy JSON contract stay unchanged.
function beginChatReply(res, cors, intervalMs=25000) {
  let started=false, finished=false;
  const cancel=()=>{
    finished=true;
    clearInterval(timer);
    res.removeListener('close',cancel);
    res.removeListener('finish',cancel);
  };
  const beat=()=>{
    if(finished||res.destroyed||res.writableEnded){ cancel();return; }
    if(!started){
      if(res.headersSent){ cancel();return; }
      res.writeHead(200,{...cors,'Content-Type':'application/json; charset=utf-8',
        'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});
      started=true;
    }
    if(!res.writableNeedDrain)res.write(' \n');
  };
  const timer=setInterval(beat,intervalMs);
  timer.unref?.();
  res.once('close',cancel);
  res.once('finish',cancel);
  return function finish(status,data) {
    if(finished||res.destroyed||res.writableEnded){cancel();return true;}
    if(!started){cancel();return false;}
    // A response which has sent headers must still convey late HTTP failures.
    const payload=status===200 ? data : {...data,ok:false,chatErrorStatus:status};
    const body=JSON.stringify(payload);
    cancel();
    res.end(body);
    return true;
  };
}
module.exports={beginChatReply};
