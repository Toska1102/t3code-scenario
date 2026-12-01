// @effect-diagnostics-next-line nodeBuiltinImport:off -- Verify a Git blob digest from the upstream release.
import * as NodeCrypto from "node:crypto";

// sodiumsun/agenttrail integrations/pi/index.js at 3785d4ea62ca58b9ded853b2e4c3b99f12c02c97.
const officialExtensionBlob = "5f968d167eea3c086ab6849be7d765e6d27dad95";

export function isOfficialPiAgentTrailExtension(bytes: Uint8Array): boolean {
  return (
    NodeCrypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") ===
    officialExtensionBlob
  );
}
