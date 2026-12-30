// One certificate authority per Branchpoint install and one wildcard certificate for *.<domain>, made with openssl.
//
// Hosts pass TLS through to Postgres (pass mode, routed by SNI), so Postgres holds the certificate itself. Every
// database and every branch has the same wildcard, carried on its disk, and a client can check it all the way with
// sslmode=verify-full and the authority's certificate.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths, writePrivate } from "./config.ts";

export interface Tls {
  certificate: string;
  key: string;
  authority: string;
  authorityFile: string;
}

function openssl(args: string[]): void {
  execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });
}

export function ensureTls(domain: string): Tls {
  const dir = paths.tls();
  const file = (name: string) => join(dir, name);
  const made = existsSync(file("server.crt")) && existsSync(file("domain")) && readFileSync(file("domain"), "utf8").trim() === domain;
  if (!made) {
    const work = mkdtempSync(join(tmpdir(), "bp-tls-"));
    try {
      const at = (name: string) => join(work, name);
      const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
      openssl(["req", "-x509", ...ec, "-days", "3650", "-subj", "/CN=Branchpoint CA", "-keyout", at("ca.key"), "-out", at("ca.crt")]);
      openssl(["req", ...ec, "-subj", `/CN=*.${domain}`, "-keyout", at("server.key"), "-out", at("server.csr")]);
      writeFileSync(at("ext"), `subjectAltName=DNS:*.${domain},DNS:${domain}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`);
      openssl(["x509", "-req", "-in", at("server.csr"), "-CA", at("ca.crt"), "-CAkey", at("ca.key"), "-CAcreateserial", "-days", "825", "-extfile", at("ext"), "-out", at("server.crt")]);
      for (const name of ["ca.key", "ca.crt", "server.key", "server.crt"]) writePrivate(file(name), readFileSync(at(name), "utf8"));
      writePrivate(file("domain"), `${domain}\n`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return {
    certificate: readFileSync(file("server.crt"), "utf8"),
    key: readFileSync(file("server.key"), "utf8"),
    authority: readFileSync(file("ca.crt"), "utf8"),
    authorityFile: file("ca.crt"),
  };
}
