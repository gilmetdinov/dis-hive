import type { BridgeToHubMessage, HubToBridgeMessage, ProtocolMessage } from 'protocol';

/** Канал, который видит Bridge: отправить Hub-сообщение. */
export interface BridgeLink {
  send(message: BridgeToHubMessage): void;
}

/**
 * In-memory канал вместо WSS (F7): Hub и Bridge живут в одном тесте.
 * Ведёт лог в обе стороны, чтобы проверять порядок и содержимое.
 */
export class InMemoryChannel {
  readonly toHub: Array<{ bridgeId: string; message: BridgeToHubMessage }> = [];
  readonly toBridge: Array<{ bridgeId: string; message: HubToBridgeMessage }> = [];

  private hubHandler: ((bridgeId: string, message: BridgeToHubMessage) => void) | undefined;
  private readonly bridgeHandlers = new Map<string, (message: HubToBridgeMessage) => void>();

  connectHub(handler: (bridgeId: string, message: BridgeToHubMessage) => void): void {
    this.hubHandler = handler;
  }

  connectBridge(bridgeId: string, handler: (message: HubToBridgeMessage) => void): BridgeLink {
    this.bridgeHandlers.set(bridgeId, handler);
    return {
      send: (message) => this.receiveFromBridge(bridgeId, message),
    };
  }

  disconnectBridge(bridgeId: string): void {
    this.bridgeHandlers.delete(bridgeId);
  }

  /** Hub → Bridge. Неизвестный Bridge — ошибка теста, а не тихая потеря. */
  sendToBridge(bridgeId: string, message: HubToBridgeMessage): void {
    const handler = this.bridgeHandlers.get(bridgeId);
    if (!handler) throw new Error(`bridge ${bridgeId} is not connected`);
    this.toBridge.push({ bridgeId, message });
    handler(message);
  }

  /** Все сообщения канала — для проверки схемами протокола. */
  protocolMessages(): ProtocolMessage[] {
    return [
      ...this.toBridge.map((entry) => entry.message),
      ...this.toHub.map((entry) => entry.message),
    ];
  }

  private receiveFromBridge(bridgeId: string, message: BridgeToHubMessage): void {
    this.toHub.push({ bridgeId, message });
    this.hubHandler?.(bridgeId, message);
  }
}
