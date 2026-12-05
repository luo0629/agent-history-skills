export type AdapterMaturity = "stable" | "local_parse" | "import_only";

export type AdapterHealthStatus =
  | "healthy"
  | "partial"
  | "unsupported_version"
  | "encrypted_use_import"
  | "error"
  | "not_found";

export type MessageRole = "user" | "assistant" | "system" | "tool";

export type MessageType =
  | "text"
  | "tool_call"
  | "tool_result"
  | "summary"
  | "other";

export interface AgentDetection {
  agent_id: string;
  display_name: string;
  maturity: AdapterMaturity;
  installed: boolean;
  data_found: boolean;
  readable: boolean;
  supported: boolean;
  indexed: boolean;
  adapter_status: AdapterHealthStatus;
  data_roots: string[];
  session_files_found: number;
  last_indexed_at: string | null;
  diagnostics: string[];
}

export interface Project {
  project_id: string;
  display_name: string;
  canonical_root_path: string | null;
  git_remote_urls: string[];
  worktree_paths: string[];
  session_count: number;
  agents: string[];
  last_active_at: string | null;
}

export interface Session {
  id: string; // "{agent_id}:{native_session_id}"
  agent_id: string;
  native_session_id: string;
  project_id: string | null;
  title: string | null;
  cwd: string | null;
  created_at: string | null;
  updated_at: string | null;
  source_path: string;
  source_format: string;
  message_count: number;
  touched_files: string[];
  branch_metadata: Record<string, unknown>;
}

export interface Message {
  id: string; // "{agent_id}:{native_session_id}:{native_msg_id}"
  session_id: string;
  agent_id: string;
  seq: number;
  role: MessageRole;
  message_type: MessageType;
  content: string;
  tool_name: string | null;
  parent_id: string | null;
  branch_id: string | null;
  timestamp: string | null;
  metadata: Record<string, unknown>;
}

export interface SessionDescriptor {
  agent_id: string;
  native_session_id: string;
  source_path: string;
  source_format: string;
  file_size: number;
  mtime_ms: number;
  extra?: Record<string, unknown>;
}

export interface ParsedSession {
  session: Session;
  messages: Message[];
  warnings: string[];
}

export interface IndexedFileRecord {
  source_key: string;
  agent_id: string;
  source_path: string;
  file_size: number;
  mtime_ms: number;
  session_ids: string[];
  status: "ok" | "error";
  error_message: string | null;
  indexed_at: string;
}

export interface SearchHit {
  message_id: string;
  session_id: string;
  native_session_id: string;
  agent_id: string;
  project_id: string | null;
  project_path: string | null;
  session_title: string | null;
  role: MessageRole;
  message_type: MessageType;
  tool_name: string | null;
  content: string;
  snippet: string;
  timestamp: string | null;
  source_path: string;
  score: number;
}

export interface HandoffSessionSummary {
  session_id: string;
  native_session_id: string;
  agent_id: string;
  title: string | null;
  created_at: string | null;
  updated_at: string | null;
  source_path: string;
  message_count: number;
  touched_files: string[];
  initial_request: string | null;
  recent_messages: Array<{
    message_id: string;
    seq: number;
    role: MessageRole;
    message_type: MessageType;
    tool_name: string | null;
    timestamp: string | null;
    content: string;
  }>;
  omitted_middle_messages: number;
}

export interface HandoffContext {
  project_id: string | null;
  project_path: string;
  excluded_agents: string[];
  included_agents: string[];
  sessions: HandoffSessionSummary[];
  total_chars: number;
  truncated: boolean;
  read_hint: string;
}

export interface AgentConfigEntry {
  enabled: boolean;
  dataDir: string;
}

export interface AppConfig {
  general: {
    databasePath: string;
    autoDiscover: boolean;
    readOnlySources: boolean;
    syncDebounceSeconds: number;
    maxContextChars: number;
    maxToolResultIndexChars: number;
  };
  agents: Record<string, AgentConfigEntry>;
  privacy: {
    redactSecrets: boolean;
    excludeProjects: string[];
    excludePatterns: string[];
  };
}
