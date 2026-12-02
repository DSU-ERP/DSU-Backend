// Generates the signing keys for self-hosted Supabase Auth + Storage, as
// KEY=value lines on stdout (written straight into a mode-600 file on the
// server; never printed to a terminal). Mirrors Supabase's own
// docker/utils/generate-keys.sh + add-new-auth-keys.sh.
//
//   JWT_SECRET        HS256 secret (legacy tokens, Storage's signed links)
//   JWT_KEYS          private JWK array for GoTrue: ES256 first (signs user
//                     sessions), HS256 second (still verifies legacy tokens)
//   JWT_JWKS          the public half, for Storage to verify ES256 tokens
//   ANON_KEY          public "publishable" key (role anon), HS256 JWT
//   SERVICE_ROLE_KEY  server-only key (role service_role), HS256 JWT
import crypto from "node:crypto";

const b64url = (value) => Buffer.from(value).toString("base64url");
const jwtSecret = crypto.randomBytes(48).toString("base64url");

const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = privateKey.export({ format: "jwk" });
const kid = crypto.randomUUID();
const oct = { kty: "oct", k: b64url(jwtSecret), alg: "HS256" };
const ec = { kty: "EC", kid, use: "sig", alg: "ES256", ext: true, crv: jwk.crv, x: jwk.x, y: jwk.y };

function hs256(payload) {
  const data = `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify(payload))}`;
  return `${data}.${crypto.createHmac("sha256", jwtSecret).update(data).digest("base64url")}`;
}
const iat = Math.floor(Date.now() / 1000);
const exp = iat + 10 * 365 * 24 * 3600;

const lines = {
  JWT_SECRET: jwtSecret,
  JWT_KEYS: JSON.stringify([{ ...ec, key_ops: ["sign", "verify"], d: jwk.d }, oct]),
  JWT_JWKS: JSON.stringify({ keys: [{ ...ec, key_ops: ["verify"] }, oct] }),
  ANON_KEY: hs256({ role: "anon", iss: "supabase", iat, exp }),
  SERVICE_ROLE_KEY: hs256({ role: "service_role", iss: "supabase", iat, exp }),
};
process.stdout.write(
  "# Auth signing keys. Never commit or print. Rotating them signs everyone out.\n" +
    Object.entries(lines).map(([k, v]) => `${k}='${v}'`).join("\n") + "\n",
);
