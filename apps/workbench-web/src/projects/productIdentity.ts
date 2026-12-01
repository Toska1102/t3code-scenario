export interface ProductIdentity {
  authenticated: boolean;
  sessionId?: string;
  requestReplayScope?: string;
  scopes?: readonly string[];
}
