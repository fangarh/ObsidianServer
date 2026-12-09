import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function createLoopbackTls(directory: string, dnsNames: string[] = [], validityDays = 1) {
  if (!Number.isSafeInteger(validityDays) || validityDays < 1) {
    throw new RangeError("TLS validity must be a positive whole number of days");
  }
  const days = String(validityDays);
  const gitOpenSsl = process.platform === "win32" && process.env.ProgramFiles
    ? join(process.env.ProgramFiles, "Git", "usr", "bin", "openssl.exe")
    : undefined;
  const openssl = process.env.R0_OPENSSL ?? (gitOpenSsl && existsSync(gitOpenSsl) ? gitOpenSsl : "openssl");
  function run(args: string[]) {
    execFileSync(openssl, args, { cwd: directory, timeout: 15_000, windowsHide: true, stdio: "pipe" });
  }

  writeFileSync(join(directory, "server.ext"), [
    "basicConstraints=critical,CA:FALSE", "keyUsage=critical,digitalSignature,keyEncipherment",
    "extendedKeyUsage=serverAuth",
    "subjectAltName=" + ["IP:127.0.0.1", ...dnsNames.map((name) => `DNS:${name}`)].join(","),
  ].join("\n"));
  run([
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", days, "-sha256",
    "-subj", "/CN=R0 identity test CA", "-keyout", "ca.key", "-out", "ca.pem",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ]);
  run([
    "req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256",
    "-subj", "/CN=127.0.0.1", "-keyout", "server.key", "-out", "server.csr",
  ]);
  run([
    "x509", "-req", "-sha256", "-days", days, "-in", "server.csr", "-extfile", "server.ext",
    "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.pem",
  ]);
  const certFile = join(directory, "server.pem");
  const keyFile = join(directory, "server.key");
  return {
    ca: readFileSync(join(directory, "ca.pem"), "utf8"),
    server: { cert: readFileSync(certFile), key: readFileSync(keyFile) },
    certFile,
    keyFile,
  };
}
