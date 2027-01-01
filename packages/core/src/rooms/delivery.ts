import type { FederatedRoomMessage, FederatedRoomRecord } from "../federation.js";

import type { GroupMemory } from "../group-memory/store.js";

export interface RoomDispatch {
  room: FederatedRoomRecord;
  roomId: string;
  text: string;
  userMessage: FederatedRoomMessage;
  memory: GroupMemory;
  question: ReturnType<GroupMemory["begin"]>;
  targets: string[];
  parseAddress: (member: string) => { botId: string; hostId: string };
  stopped: () => boolean;
}

export interface RoomReply {
  ok?: boolean;
  bot_name?: string;
  text?: string;
  error?: string;
}
