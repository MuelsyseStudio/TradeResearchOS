export interface HlgSource {
  id: string;
  title: string;
}

export interface HlgNode {
  id: string;
  level: 'L1' | 'L2' | 'L3';
  label: string;
  description: string;
}

export interface HlgEdge {
  id: string;
  from: string;
  to: string;
  relation: string;
  mechanism: string;
  preconditions: string;
  invalidation: string;
  citation: string;
  status: string;
}

export interface HlgGraph {
  source: HlgSource & { graphHash: string };
  nodes: HlgNode[];
  edges: HlgEdge[];
}

export interface HlgEvidence {
  donorTitle: string;
  passages: {
    propId: string;
    chunkId: string;
    anchor: string;
    before: string;
    quote: string;
    after: string;
  }[];
}
