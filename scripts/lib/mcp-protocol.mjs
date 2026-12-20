import readline from "node:readline";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/**
 * Minimal, strictly spec-compliant MCP JSON-RPC 2.0 stdio server with zero npm dependencies.
 * Never writes anything other than newline-delimited JSON-RPC messages to stdout.
 */
export class McpStdioServer {
  constructor({ name, version, instructions = "", input = process.stdin, output = process.stdout }) {
    this.serverInfo = { name, version };
    this.instructions = instructions;
    this.input = input;
    this.output = output;
    this.tools = new Map();
    this.inFlightRequests = new Map();
    this.rl = null;
  }

  registerTool(definition, handler) {
    this.tools.set(definition.name, { definition, handler });
  }

  _send(message) {
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  _sendResult(id, result) {
    this._send({ jsonrpc: "2.0", id, result });
  }

  _sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    this._send({ jsonrpc: "2.0", id, error });
  }

  async _handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === "notifications/initialized") {
      return;
    }

    if (method === "notifications/cancelled") {
      const reqId = params?.requestId;
      const controller = this.inFlightRequests.get(String(reqId));
      if (controller) {
        controller.abort();
      }
      return;
    }

    if (isNotification) {
      return;
    }

    try {
      if (method === "initialize") {
        const clientVersion = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)
          ? clientVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];

        const result = {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: this.serverInfo,
        };
        if (this.instructions) {
          result.instructions = this.instructions;
        }
        this._sendResult(id, result);
        return;
      }

      if (method === "ping") {
        this._sendResult(id, {});
        return;
      }

      if (method === "tools/list") {
        const tools = Array.from(this.tools.values()).map((entry) => entry.definition);
        this._sendResult(id, { tools });
        return;
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const entry = this.tools.get(toolName);
        if (!entry) {
          this._sendError(id, -32602, `Unknown tool: ${toolName}`);
          return;
        }

        const controller = new AbortController();
        const key = String(id);
        this.inFlightRequests.set(key, controller);
        try {
          const result = await entry.handler(toolArgs, { signal: controller.signal, requestId: id });
          this._sendResult(id, result);
        } catch (err) {
          this._sendResult(id, {
            isError: true,
            content: [
              {
                type: "text",
                text: `Tool "${toolName}" failed: ${err?.message || String(err)}`,
              },
            ],
          });
        } finally {
          this.inFlightRequests.delete(key);
        }
        return;
      }

      this._sendError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      this._sendError(id, -32603, err?.message || "Internal server error");
    }
  }

  start() {
    this.rl = readline.createInterface({
      input: this.input,
      crlfDelay: Infinity,
    });

    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        this._sendError(null, -32700, `Parse error: ${err.message}`);
        return;
      }

      // Handle requests concurrently so multiple /swarm workers or ping checks never head-of-line block
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          void this._handleMessage(item);
        }
      } else {
        void this._handleMessage(parsed);
      }
    });

    const shutdown = () => {
      this.stop();
    };
    this.rl.on("close", shutdown);
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }

  stop() {
    for (const controller of this.inFlightRequests.values()) {
      controller.abort();
    }
    this.inFlightRequests.clear();
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
  }
}
