import { validateWithJsonSchema, type SchemaValidationResult } from "./json-schema";

interface SchemaWorkerRequest {
  id: number;
  sourceJson: string;
  schemaJson: string;
}

interface SchemaWorkerResponse {
  id: number;
  result: SchemaValidationResult;
}

self.onmessage = (event: MessageEvent<SchemaWorkerRequest>) => {
  const { id, sourceJson, schemaJson } = event.data;
  const result = validateWithJsonSchema(sourceJson, schemaJson);
  const response: SchemaWorkerResponse = { id, result };
  self.postMessage(response);
};
