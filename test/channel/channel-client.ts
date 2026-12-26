/**
 * ISS-1545: a real SDK server and client over an in-memory transport pair.
 *
 * The watcher used to be tested against a hand-written object that carried a
 * method the SDK does not have, so every row passed while no event could
 * reach a session. Nothing here stands in for the SDK: what a row reads is
 * what a connected client received.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

export interface ReceivedNotification {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface ChannelClient {
  readonly server: McpServer;
  /** Every notification the client received, in order of arrival. */
  readonly notifications: ReceivedNotification[];
  close(): Promise<void>;
}

/** The capabilities src/mcp/index.ts declares for the two channel methods. */
function channelServer(): McpServer {
  return new McpServer(
    { name: "storybloq-channel-test", version: "0.0.0" },
    { capabilities: { experimental: { "claude/channel": {}, "claude/channel/permission": {} } } },
  );
}

/** Connects a client; pass a server from `unconnectedServer` to connect it later than its watcher. */
export async function connectChannelClient(server: McpServer = channelServer()): Promise<ChannelClient> {
  const client = new Client({ name: "channel-test", version: "0.0.0" });
  const notifications: ReceivedNotification[] = [];
  client.fallbackNotificationHandler = async (n) => {
    notifications.push({ method: n.method, params: n.params });
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, notifications, close: () => client.close() };
}

/** A real server with no transport: the SDK itself refuses every send ("Not connected"). */
export function unconnectedServer(): McpServer {
  return channelServer();
}
