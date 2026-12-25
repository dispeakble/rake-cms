#!/usr/bin/env tsx
import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import { Command } from "commander";

function run(command: string, cwd?: string): string {
  return execSync(command, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], cwd }).trim();
}

function runSoft(command: string, cwd?: string): { ok: boolean; out: string } {
  try {
    return { ok: true, out: run(command, cwd) };
  } catch (e: any) {
    return { ok: false, out: `${e?.stdout || ""}${e?.stderr || ""}`.trim() };
  }
}

function q(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function copyDir(src: string, dest: string, useSudo: boolean, dryRun: boolean): void {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing source directory: ${src}`);
  }

  const baseCmd = `rsync -a --delete ${q(src + "/")} ${q(dest + "/")}`;
  const cmd = useSudo ? `sudo -n ${baseCmd}` : baseCmd;

  if (dryRun) {
    console.log(`[dry-run] ${cmd}`);
    return;
  }

  run(useSudo ? `sudo -n mkdir -p ${q(dest)}` : `mkdir -p ${q(dest)}`);
  run(cmd);
}

function wp(pathArg: string, command: string, useSudo: boolean, dryRun: boolean): string {
  const allowRoot = useSudo ? " --allow-root" : "";
  const base = `wp --path=${q(pathArg)}${allowRoot} ${command}`;
  const cmd = useSudo ? `sudo -n ${base}` : base;
  if (dryRun) {
    console.log(`[dry-run] ${cmd}`);
    return "";
  }
  return run(cmd);
}

function resolveGeneratedSlug(root: string, requestedSlug: string): string {
  const exact = path.join(root, "generated-sites", requestedSlug);
  if (fs.existsSync(exact)) return requestedSlug;

  const base = path.join(root, "generated-sites");
  if (!fs.existsSync(base)) throw new Error(`Missing generated-sites directory: ${base}`);

  const dirs = fs.readdirSync(base)
    .filter((d) => fs.existsSync(path.join(base, d, "wp-theme")))
    .sort((a, b) => fs.statSync(path.join(base, b)).mtimeMs - fs.statSync(path.join(base, a)).mtimeMs);

  const match = dirs.find((d) => d.startsWith(requestedSlug) || requestedSlug.startsWith(d));
  if (match) return match;
  if (dirs.length === 0) throw new Error(`No generated WordPress site found in ${base}`);
  return dirs[0];
}

export const wpAiPhase2ApacheCommand = new Command("wp:ai-phase2-apache")
  .description("Phase 2 on Apache WordPress (no containers): sync theme/plugins and activate WP/AI stack")
  .requiredOption("--slug <slug>", "Generated site slug (folder under generated-sites)")
  .requiredOption("--wp-path <path>", "Target Apache WordPress root path (contains wp-config.php)")
  .option("--wp-url <url>", "Force siteurl/home to this URL")
  .option("--use-sudo", "Run filesystem/wp-cli commands with sudo -n")
  .option("--skip-install-connectors", "Skip install for ai-services and ai-provider-for-openai")
  .option("--sync-only", "Only sync theme/plugins files; skip wp-cli activation/install steps")
  .option("--dry-run", "Print actions without modifying files")
  .action(async (options) => {
    const root = process.cwd();
    const effectiveSlug = resolveGeneratedSlug(root, options.slug);
    const siteDir = path.join(root, "generated-sites", effectiveSlug);
    const wpPath = path.resolve(options.wpPath);
    const useSudo = !!options.useSudo;
    const dryRun = !!options.dryRun;

    const generatedTheme = path.join(siteDir, "wp-theme");
    const generatedBridge = path.join(siteDir, "wp-plugins", "rake-ai-bridge");
    const generatedProvider = path.join(siteDir, "wp-plugins", "rake-ai-provider-deepseek");

    if (!fs.existsSync(generatedTheme) || !fs.existsSync(generatedBridge) || !fs.existsSync(generatedProvider)) {
      throw new Error(`Generated WP artifacts missing for slug=${effectiveSlug}. Run rapid:deploy with GENERATOR_OUTPUT=wordpress first.`);
    }

    if (!dryRun && !options.syncOnly) {
      const check = runSoft(useSudo ? `sudo -n test -f ${q(path.join(wpPath, "wp-config.php"))}` : `test -f ${q(path.join(wpPath, "wp-config.php"))}`);
      if (!check.ok) {
        throw new Error(`Target path is not a WordPress install or unreadable: ${wpPath}`);
      }
    }

    const targetTheme = path.join(wpPath, "wp-content", "themes", "rake-generated-theme");
    const targetBridge = path.join(wpPath, "wp-content", "plugins", "rake-ai-bridge");
    const targetProvider = path.join(wpPath, "wp-content", "plugins", "rake-ai-provider-deepseek");

    console.log(`\n[wp:ai-phase2-apache] slug=${effectiveSlug}`);
    console.log(`[wp:ai-phase2-apache] source=${siteDir}`);
    console.log(`[wp:ai-phase2-apache] wpPath=${wpPath}`);

    console.log("[1/5] Sync generated theme/plugins to Apache WordPress");
    copyDir(generatedTheme, targetTheme, useSudo, dryRun);
    copyDir(generatedBridge, targetBridge, useSudo, dryRun);
    copyDir(generatedProvider, targetProvider, useSudo, dryRun);

    console.log("[2/5] Activate theme + core plugins");
    if (options.syncOnly) {
      console.log("[skip] --sync-only set (no wp-cli actions)");
    } else {
      wp(wpPath, "theme activate rake-generated-theme", useSudo, dryRun);
      wp(wpPath, "plugin activate rake-ai-bridge rake-ai-provider-deepseek", useSudo, dryRun);
    }

    if (!options.skipInstallConnectors) {
      console.log("[3/5] Install/activate WordPress AI connectors (Phase 2)");
      if (options.syncOnly) {
        console.log("[skip] --sync-only set (connector install skipped)");
      } else {
        const aiServicesInstalled = runSoft((useSudo ? "sudo -n " : "") + `wp --path=${q(wpPath)}${useSudo ? " --allow-root" : ""} plugin is-installed ai-services`);
        if (!aiServicesInstalled.ok) {
          wp(wpPath, "plugin install ai-services --activate", useSudo, dryRun);
        } else {
          wp(wpPath, "plugin activate ai-services", useSudo, dryRun);
        }

        const openAiConnectorInstalled = runSoft((useSudo ? "sudo -n " : "") + `wp --path=${q(wpPath)}${useSudo ? " --allow-root" : ""} plugin is-installed ai-provider-for-openai`);
        if (!openAiConnectorInstalled.ok) {
          wp(wpPath, "plugin install ai-provider-for-openai --activate", useSudo, dryRun);
        } else {
          wp(wpPath, "plugin activate ai-provider-for-openai", useSudo, dryRun);
        }
      }
    } else {
      console.log("[3/5] Skipped connector install (--skip-install-connectors)");
    }

    console.log("[4/5] Optional URL fix");
    if (options.wpUrl) {
      if (options.syncOnly) {
        console.log("[skip] --sync-only set (home/siteurl update skipped)");
      } else {
        wp(wpPath, `option update home ${q(options.wpUrl)}`, useSudo, dryRun);
        wp(wpPath, `option update siteurl ${q(options.wpUrl)}`, useSudo, dryRun);
      }
    } else {
      console.log("[skip] --wp-url not provided");
    }

    console.log("[5/5] Verify plugin stack");
    if (options.syncOnly) {
      console.log("[skip] --sync-only set (wp plugin list skipped)");
    } else {
      const list = wp(wpPath, "plugin list --fields=name,status,version --format=table", useSudo, dryRun);
      if (list) console.log(list);
    }

    console.log("[wp:ai-phase2-apache] done");
  });
