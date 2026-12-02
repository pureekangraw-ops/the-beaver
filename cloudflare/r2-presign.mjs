import { AwsClient } from "aws4fetch";

// Works only against R2's S3 endpoint; never sign a custom domain URL.
// Credentials must be scoped to the customer bucket (do not reuse Factory credentials).
export async function signR2PutUrl(env, { key, ttlSeconds }) {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 900) {
    throw new TypeError("Invalid presigned PUT expiry");
  }
  if (!env?.CF_ACCOUNT_ID || !env?.R2_BUCKET_NAME || !env?.R2_ACCESS_KEY_ID || !env?.R2_SECRET_ACCESS_KEY) {
    throw new Error("R2 S3 signing credentials are not configured");
  }
  const client = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: "s3",
    region: "auto",
  });
  const endpoint = new URL(`https://${env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com/`);
  endpoint.pathname = `/${encodeURIComponent(env.R2_BUCKET_NAME)}/${key.split("/").map(encodeURIComponent).join("/")}`;
  endpoint.searchParams.set("X-Amz-Expires", String(ttlSeconds));
  const signed = await client.sign(new Request(endpoint, {
    method: "PUT",
    headers: { "Content-Type": "image/png" },
  }), { aws: { signQuery: true, allHeaders: true } });
  return signed.url.toString();
}
