import { createServer } from "node:http";

createServer((request, response) => {
  if (request.method === "GET" && request.url === "/v1/models") {
    response.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ object: "list", data: [{ id: "qwen3.6-35b-a3b", object: "model" }] }));
    return;
  }
  if (request.method === "POST" && request.url === "/v1/chat/completions") {
    request.resume();
    console.log("POST /v1/chat/completions rejected with 404 model_not_found");
    response.writeHead(404, { "content-type": "application/json" })
      .end(JSON.stringify({ error: { message: "Isolated acceptance model is unavailable", code: "model_not_found" } }));
    return;
  }
  response.writeHead(404).end();
}).listen(18086, "0.0.0.0");
