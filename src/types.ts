// Shapes observed in neo.character.ai responses (web client, Dec 2026).

export interface TurnKey {
  chat_id: string;
  turn_id: string;
}

export interface Author {
  author_id: string;
  name: string;
  is_human?: boolean;
}

export interface Candidate {
  candidate_id: string;
  create_time?: string;
  raw_content?: string;
  is_final?: boolean;
  model_type?: string;
}

export interface Turn {
  turn_key: TurnKey;
  create_time: string;
  last_update_time: string;
  state: string;
  author: Author;
  candidates: Candidate[];
  primary_candidate_id: string;
}

export interface Chat {
  chat_id: string;
  create_time: string;
  creator_id: string;
  character_id: string;
  state: string;
  type: string;
  visibility: string;
  character_name?: string;
  character_avatar_uri?: string;
}

export interface CharacterInfo {
  external_id: string;
  name: string;
  title: string;
  description: string;
  greeting: string;
  visibility: string;
  avatar_file_name: string;
  user__username: string;
  participant__num_interactions: number;
  [k: string]: unknown;
}

export interface SearchCharacter {
  external_id: string;
  name: string;
  title?: string;
  description?: string;
  greeting?: string;
  user__username?: string;
  participant__num_interactions?: number;
  [k: string]: unknown;
}

export interface NeoUser {
  user: {
    user: { username: string; id: number; first_name: string; account: { name: string } };
    name: string;
    [k: string]: unknown;
  };
}

/** Incoming websocket message (server -> client). */
export interface WsMessage {
  command?: string; // add_turn | update_turn | create_chat_response | neo_error | ok | ...
  request_id?: string;
  turn?: Turn;
  chat?: Chat;
  comment?: string;
  error_code?: number;
  sub_code?: number;
  [k: string]: unknown;
}
