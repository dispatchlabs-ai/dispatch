import { PostgresPassword } from "@dispatch/postgres";
import { awsCredentials, signAws } from "@dispatch/runner/gateway";

/** Resolve only the password. The trusted configuration pins the server and login. */
export function managedPassword(arn: string, connectionString: string): PostgresPassword {
  const match = /^arn:aws:secretsmanager:([a-z0-9-]+):\d{12}:secret:[\w/+=.@!-]+$/.exec(arn);
  if (!match) throw new Error("Expected a Secrets Manager secret ARN.");
  const region = match[1]!;
  const url = new URL(`https://secretsmanager.${region}.amazonaws.com/`);
  const user = decodeURIComponent(new URL(connectionString).username);
  const credentials = awsCredentials();
  const body = JSON.stringify({ SecretId: arn, VersionStage: "AWSCURRENT" });
  return new PostgresPassword(async () => {
    const headers = signAws({
      url, region, method: "POST", service: "secretsmanager", body, credentials: await credentials(),
      headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": "secretsmanager.GetSecretValue" },
    });
    const response = await fetch(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Could not retrieve the database secret.");
    }
    const result = await response.json() as { SecretString: string };
    const secret = JSON.parse(result.SecretString);
    if (secret.username !== user || typeof secret.password !== "string" || !secret.password) {
      throw new Error("Invalid database credentials.");
    }
    return secret.password;
  });
}
