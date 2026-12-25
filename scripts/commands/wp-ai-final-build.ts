#!/usr/bin/env tsx
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { execSync } from "child_process";
import { Command } from "commander";

function run(command: string, cwd?: string): string {
  return execSync(command, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], cwd }).trim();
}

function runSoft(command: string, cwd?: string): { ok: boolean; out: string } {
  try {
    return { ok: true, out: run(command, cwd) };
  } catch (e: any) {
    const out = `${e?.stdout || ""}${e?.stderr || ""}`.trim();
    return { ok: false, out };
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function upsertEnv(envPath: string, key: string, value: string): void {
  const current = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf-8") : "";
  const line = `${key}=${value}`;
  if (new RegExp(`^${key}=`, "m").test(current)) {
    fs.writeFileSync(envPath, current.replace(new RegExp(`^${key}=.*$`, "m"), line));
  } else {
    fs.writeFileSync(envPath, `${current}${current.endsWith("\n") || current.length === 0 ? "" : "\n"}${line}\n`);
  }
}

function parseCompose(composePath: string): {
  port: number;
  dbName: string;
  dbUser: string;
  dbPassword: string;
  dbHost: string;
  dbRootPassword: string;
} {
  const text = fs.readFileSync(composePath, "utf-8");
  const port = Number((text.match(/127\.0\.0\.1:(\d+):80/) || [])[1]);
  if (!port) throw new Error(`Cannot parse local port from ${composePath}`);

  const dbName = (text.match(/WORDPRESS_DB_NAME:\s*([^\s]+)/) || [])[1] || "wordpress";
  const dbUser = (text.match(/WORDPRESS_DB_USER:\s*([^\s]+)/) || [])[1] || "wp_user";
  const dbPassword = (text.match(/WORDPRESS_DB_PASSWORD:\s*([^\s]+)/) || [])[1] || "wp_password";
  const dbHost = (text.match(/WORDPRESS_DB_HOST:\s*([^\s]+)/) || [])[1] || "db:3306";
  const dbRootPassword = (text.match(/MYSQL_ROOT_PASSWORD:\s*([^\s]+)/) || [])[1] || "wp_root_password";

  return { port, dbName, dbUser, dbPassword, dbHost, dbRootPassword };
}

function resolveSiteDir(root: string, requestedSlug: string): { slug: string; siteDir: string; resolvedFromFallback: boolean } {
  const direct = path.join(root, "generated-sites", requestedSlug);
  if (fs.existsSync(path.join(direct, "wp-docker", "docker-compose.yml"))) {
    return { slug: requestedSlug, siteDir: direct, resolvedFromFallback: false };
  }

  const base = path.join(root, "generated-sites");
  const candidates = fs.existsSync(base)
    ? fs.readdirSync(base)
        .filter((d) => fs.existsSync(path.join(base, d, "wp-docker", "docker-compose.yml")))
        .map((d) => ({ slug: d, siteDir: path.join(base, d), mtime: fs.statSync(path.join(base, d)).mtimeMs }))
    : [];

  const bySimilarity = candidates.filter((c) => c.slug.startsWith(requestedSlug) || requestedSlug.startsWith(c.slug));
  if (bySimilarity.length === 1) {
    return { slug: bySimilarity[0].slug, siteDir: bySimilarity[0].siteDir, resolvedFromFallback: true };
  }

  if (candidates.length === 0) {
    throw new Error(`Missing generated site for slug=${requestedSlug} under ${base}`);
  }

  candidates.sort((a, b) => b.mtime - a.mtime);
  return { slug: candidates[0].slug, siteDir: candidates[0].siteDir, resolvedFromFallback: true };
}

function wpCli(project: string, composeDir: string, dbHost: string, dbUser: string, dbPassword: string, dbName: string, cmd: string): string {
  const wordpressContainer = `${project}-wordpress-1`;
  const network = `${project}_wp_network`;

  const fullCmd = [
    "docker run --rm",
    "--user 0:0",
    `--network ${network}`,
    `--volumes-from ${wordpressContainer}`,
    `-e WORDPRESS_DB_HOST=${dbHost}`,
    `-e WORDPRESS_DB_USER=${dbUser}`,
    `-e WORDPRESS_DB_PASSWORD=${dbPassword}`,
    `-e WORDPRESS_DB_NAME=${dbName}`,
    "wordpress:cli",
    `wp ${cmd} --allow-root --path=/var/www/html`,
  ].join(" ");

  let lastErr = "";
  for (let i = 0; i < 3; i++) {
    const res = runSoft(fullCmd, composeDir);
    if (res.ok) return res.out;
    lastErr = res.out;
    if (!lastErr.includes("Error establishing a database connection")) break;
  }
  throw new Error(lastErr || `wp-cli command failed: ${cmd}`);
}

function ensureDatabase(project: string, composeDir: string, dbName: string, dbUser: string, dbPassword: string, dbRootPassword: string): void {
  const sql = [
    "CREATE DATABASE IF NOT EXISTS `" + dbName + "`;",
    "CREATE USER IF NOT EXISTS '" + dbUser + "'@'%' IDENTIFIED BY '" + dbPassword + "';",
    "GRANT ALL PRIVILEGES ON `" + dbName + "`.* TO '" + dbUser + "'@'%';",
    "FLUSH PRIVILEGES;",
  ].join(" ");

  const cmd = [
    `docker exec ${project}-db-1`,
    "sh -lc",
    shellQuote(`mysql -uroot -p${dbRootPassword} -e ${shellQuote(sql)}`),
  ].join(" ");

  run(cmd, composeDir);
}

export const wpAiFinalBuildCommand = new Command("wp:ai-final-build")
  .description("Run WordPress AI bridge final-build flow for a generated WP site")
  .requiredOption("--slug <slug>", "Generated site slug (folder under generated-sites)")
  .option("--payload <path>", "Path to JSON payload file for /rake/v1/generate-site")
  .option("--token <token>", "Bridge token (auto-generated if omitted)")
  .option("--skip-ai-engine", "Skip AI Engine plugin install")
  .action(async (options) => {
    const root = process.cwd();
    const resolved = resolveSiteDir(root, options.slug);
    const siteDir = resolved.siteDir;
    const effectiveSlug = resolved.slug;
    const composeDir = path.join(siteDir, "wp-docker");
    const composePath = path.join(composeDir, "docker-compose.yml");
    const envPath = path.join(composeDir, ".env");

    if (resolved.resolvedFromFallback) {
      console.log(`[wp:ai-final-build] resolved slug ${options.slug} -> ${effectiveSlug}`);
    }

    if (!fs.existsSync(composePath)) {
      throw new Error(`Missing compose file: ${composePath}`);
    }

    const token = options.token || crypto.randomBytes(16).toString("hex");
    if (!fs.existsSync(envPath)) {
      const envExample = path.join(composeDir, ".env.example");
      if (fs.existsSync(envExample)) fs.copyFileSync(envExample, envPath);
      else fs.writeFileSync(envPath, "");
    }
    upsertEnv(envPath, "RAKE_BRIDGE_TOKEN", token);

    const parsed = parseCompose(composePath);
    const { port, dbName, dbUser, dbPassword, dbHost, dbRootPassword } = parsed;
    const siteUrl = `http://127.0.0.1:${port}`;
    const project = `wp-${effectiveSlug}`.replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").slice(0, 40);

    console.log(`\n[wp:ai-final-build] site=${effectiveSlug} port=${port} project=${project}`);
    console.log("[wp:ai-final-build] docker compose up -d");
    run(`docker compose -p ${project} up -d`, composeDir);

    ensureDatabase(project, composeDir, dbName, dbUser, dbPassword, dbRootPassword);

    const hasConfig = runSoft(`docker exec ${project}-wordpress-1 sh -lc 'test -f /var/www/html/wp-config.php'`, composeDir).ok;
    if (!hasConfig) {
      console.log("[wp:ai-final-build] Creating wp-config.php");
      wpCli(project, composeDir, dbHost, dbUser, dbPassword, dbName, `config create --dbname=${dbName} --dbuser=${dbUser} --dbpass=${dbPassword} --dbhost=${dbHost} --skip-check`);
    }

    const installed = runSoft(
      [
        "docker run --rm --user 0:0",
        `--network ${project}_wp_network`,
        `--volumes-from ${project}-wordpress-1`,
        `-e WORDPRESS_DB_HOST=${dbHost}`,
        `-e WORDPRESS_DB_USER=${dbUser}`,
        `-e WORDPRESS_DB_PASSWORD=${dbPassword}`,
        `-e WORDPRESS_DB_NAME=${dbName}`,
        "wordpress:cli wp core is-installed --allow-root --path=/var/www/html",
      ].join(" "),
      composeDir
    ).ok;

    if (!installed) {
      console.log("[wp:ai-final-build] Installing WordPress core");
      wpCli(project, composeDir, dbHost, dbUser, dbPassword, dbName, `core install --url=${siteUrl} --title='${effectiveSlug}' --admin_user=admin --admin_password=admin123 --admin_email=admin@example.com`);
    }

    console.log("[wp:ai-final-build] Activating theme/plugins");
    wpCli(project, composeDir, dbHost, dbUser, dbPassword, dbName, "theme activate rake-generated-theme");
    wpCli(project, composeDir, dbHost, dbUser, dbPassword, dbName, "plugin activate rake-ai-bridge rake-ai-provider-deepseek");

    if (!options.skipAiEngine) {
      const hasAi = runSoft(
        [
          "docker run --rm --user 0:0",
          `--network ${project}_wp_network`,
          `--volumes-from ${project}-wordpress-1`,
          `-e WORDPRESS_DB_HOST=${dbHost}`,
          `-e WORDPRESS_DB_USER=${dbUser}`,
          `-e WORDPRESS_DB_PASSWORD=${dbPassword}`,
          `-e WORDPRESS_DB_NAME=${dbName}`,
          "wordpress:cli wp plugin is-installed ai-engine --allow-root --path=/var/www/html",
        ].join(" "),
        composeDir
      ).ok;

      if (!hasAi) {
        console.log("[wp:ai-final-build] Installing ai-engine");
        wpCli(project, composeDir, dbHost, dbUser, dbPassword, dbName, "plugin install ai-engine --activate");
      } else {
        wpCli(project, composeDir, dbHost, dbUser, dbPassword, dbName, "plugin activate ai-engine");
      }
    }

    const payloadPath = options.payload
      ? path.resolve(options.payload)
      : path.join(siteDir, "qa", "rake-ai-payload.json");

    if (!options.payload) {
      fs.mkdirSync(path.dirname(payloadPath), { recursive: true });
      const payload = {
        site: { slug: effectiveSlug, name: effectiveSlug },
        pages: [
          {
            slug: "home",
            title: "Home",
            html: "<section><h1>Draft</h1><p>Generated by RAKE AI bridge.</p></section>",
            status: "draft",
          },
        ],
        sections: [],
        facts: { source: "rake-wp-ai-final-build" },
      };
      fs.writeFileSync(payloadPath, JSON.stringify(payload, null, 2));
    }

    const endpoint = `${siteUrl}/?rest_route=/rake/v1/generate-site`;
    const responsePath = path.join(siteDir, "qa", "rake-ai-response.json");
    fs.mkdirSync(path.dirname(responsePath), { recursive: true });

    console.log(`[wp:ai-final-build] POST ${endpoint}`);
    const httpCode = run(
      `curl -s -o ${responsePath} -w '%{http_code}' -X POST '${endpoint}' -H 'Content-Type: application/json' -H 'x-rake-token: ${token}' --data-binary @${payloadPath}`,
      root
    );

    const responseText = fs.readFileSync(responsePath, "utf-8");
    let pageCount = "?";
    try {
      pageCount = String(JSON.parse(responseText)?.pageCount ?? "?");
    } catch {
      // keep default
    }

    console.log(`[wp:ai-final-build] HTTP ${httpCode}`);
    console.log(`[wp:ai-final-build] payload=${payloadPath}`);
    console.log(`[wp:ai-final-build] response=${responsePath}`);
    console.log(`[wp:ai-final-build] pageCount=${pageCount}`);

    if (httpCode !== "200") {
      throw new Error(`Bridge call failed with HTTP ${httpCode}: ${responseText.slice(0, 400)}`);
    }

    console.log("[wp:ai-final-build] done");
  });
