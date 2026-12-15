import { compareJsonDocuments, type CompareJsonResult } from "./json-diff";

interface DiffWorkerRequest {
  id: number;
  leftJson: string;
  rightJson: string;
  ignoreKeyOrder?: boolean;
}

interface DiffWorkerResponse {
  id: number;
  result: CompareJsonResult;
}

self.onmessage = (event: MessageEvent<DiffWorkerRequest>) => {
  const { id, leftJson, rightJson, ignoreKeyOrder } = event.data;
  const result = compareJsonDocuments(leftJson, rightJson, { ignoreKeyOrder });
  const response: DiffWorkerResponse = { id, result };
  self.postMessage(response);
};
