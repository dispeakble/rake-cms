#!/usr/bin/env tsx
/**
 * Rapid Deploy — one-command website generation + multi-tenant deployment.
 *
 * Orchestrates the full pipeline:
 *   scrape → create site → generate theme → seed CMS → deploy
 *
 * Deploys to [slug].alexawebservers.com via Virtualmin + Apache.
 *
 * Usage:
 *   npm run cli rapid:deploy -- --business "La Tajea, Pje. Cabezos Sau 10, Adeje"
 *   npm run cli rapid:deploy -- --url https://customer-site.com
 *   npm run cli rapid:deploy -- --url https://oldsite.com --business "Joe's Pizza"
 *   npm run cli rapid:deploy -- --business "Downtown Dental, Austin" --deploy
 */

import { Command } from "commander";
import { intro, text, select, confirm, isCancel, cancel, outro, spinner } from "@clack/prompts";
import { scrapeWebsite } from "@/lib/scraper/web-scraper";
import { searchBusiness } from "@/lib/scraper/maps-scraper";
import { scrapePhotos } from "@/lib/scraper/photo-scraper";
import { searchBusinessWithBrave } from "@/lib/scraper/brave-scraper";
import { generateTheme } from "@/lib/theme-generator/index";
import { seedSite } from "@/lib/seeder/site-seeder";
import { slugify } from "@/lib/site-context";
import path from "path";
import fs from "fs/promises";
import { execSync } from "child_process";
import { randomBytes } from "crypto";

function generatePassword(): string {
  return randomBytes(18).toString("base64");
}

export const rapidDeployCommand = new Command("rapid:deploy")
  .description("One-command: scrape → create site → generate theme → seed CMS → deploy to subdomain")
  .option("-u, --url <url>", "Customer's existing website URL to scrape")
  .option("-b, --business <query>", "Business name + full address (e.g. \"La Tajea, Pje. Cabezos Sau 10, Adeje\")")
  .option("-n, --name <name>", "Override business name")
  .option("-d, --deploy", "Enable Virtualmin deployment to subdomain")
  .option("--no-build", "Skip build step")
  .option("--no-seed", "Skip seeding content to CMS")
  .option("--no-crawl-test", "Skip post-run Playwright crawl validation")
  .option("--wp-ai-final-build", "When GENERATOR_OUTPUT=wordpress, auto-run local WP AI bridge final build after theme generation")
  .option("--wp-phase2-apache", "When GENERATOR_OUTPUT=wordpress, apply Phase 2 directly to an Apache WordPress path (no containers)")
  .option("--wp-apache-path <path>", "Target Apache WordPress root path (required with --wp-phase2-apache)")
  .option("--wp-url <url>", "Optional URL to set as home/siteurl during Apache Phase 2 apply")
  .option("--wp-use-sudo", "Use sudo -n for Apache Phase 2 filesystem/wp-cli operations")
  .option("--dry-run", "Show what would be done without writing anything")
  .action(async (options) => {
    intro("🚀 Rake CMS — Rapid Deploy (Multi-Tenant)");

    console.log("");
    console.log("  ╔══════════════════════════════════════════════════╗");
    console.log("  ║   Rapid Deploy Pipeline                         ║");
    console.log("  ║   scrape → create site → theme → seed → deploy  ║");
    console.log("  ╚══════════════════════════════════════════════════╝");
    console.log("");

    // Collect inputs
    let url = options.url;
    let businessQuery = options.business;

    if (!url && !businessQuery) {
      const sourceType = await select({
        message: "Where should we get the customer data?",
        options: [
          { value: "url", label: "Scrape their existing website" },
          { value: "maps", label: "Search Google Maps / Places" },
          { value: "both", label: "Both (website + Google Maps)" },
        ],
      });

      if (isCancel(sourceType)) {
        cancel("Operation cancelled.");
        process.exit(0);
      }

      if (sourceType === "url" || sourceType === "both") {
        url = await text({
          message: "Customer website URL:",
          placeholder: "https://example.com",
          validate: (v: string | undefined) => (!v ? "URL is required" : undefined),
        });
        if (isCancel(url)) process.exit(0);
      }

      if (sourceType === "maps" || sourceType === "both") {
        businessQuery = await text({
          message: "Business name + full address (for Google Maps):",
          placeholder: "La Tajea, Pje. Cabezos Sau 10, Adeje, Tenerife",
          validate: (v: string | undefined) => (!v ? "Business query is required" : undefined),
        });
        if (isCancel(businessQuery)) process.exit(0);
      }
    }

    const doDeploy = options.deploy !== undefined
      ? options.deploy
      : await confirm({
          message: "Create Virtualmin subdomain and deploy?",
          initialValue: true,
        });
    if (isCancel(doDeploy)) process.exit(0);

    // Determine business name and slug
    const rawName = options.name || businessQuery?.split(",")[0]?.trim() || "Customer Site";
    const slug = slugify(rawName);
    const subdomain = `${slug}.alexawebservers.com`;
    const outputDir = process.cwd();
    const generatorOutput = process.env.GENERATOR_OUTPUT || "nextjs";
    const isWordPressOutput = generatorOutput === "wordpress";

    console.log("\n  📋 Site Info:");
    console.log(`     Name: ${rawName}`);
    console.log(`     Slug: ${slug}`);
    console.log(`     URL:  https://${subdomain}`);
    console.log("");

    // Phase 1: Scrape
    let site = null;
    let business = null;

    if (url) {
      console.log("\n" + "=".repeat(50));
      console.log("  PHASE 1: Scraping Website");
      console.log("=".repeat(50));
      try {
        site = await scrapeWebsite(url);
      } catch (error) {
        console.error(`\n❌ Website scraping failed: ${(error as Error).message}`);
        console.log("   Continuing with available data...");
      }
    }

    if (businessQuery) {
      console.log("\n" + "=".repeat(50));
      console.log("  PHASE 1b: Google Maps Data");
      console.log("=".repeat(50));
      try {
        business = await searchBusiness(businessQuery);
        if (business && business.rating > 0) {
          console.log(`   ⭐ Rating: ${business.rating}/5 (${business.totalRatings} reviews)`);
        }
      } catch (error) {
        console.error(`\n❌ Maps lookup failed: ${(error as Error).message}`);
      }
    }

    if (!site && !business) {
      console.log("\n⚠️  No data could be scraped. Using generated content instead.");
    }

    // Phase 1c: Brave Search — discover images, reviews, and content from web
    console.log("\n" + "=".repeat(50));
    console.log("  PHASE 1c: Brave Search Enrichment");
    console.log("=".repeat(50));

    let braveData = null;
    const braveName = options.name || business?.name || site?.businessName || businessQuery?.split(",")[0]?.trim() || rawName;
    const braveLocation = business?.city || site?.pages[0]?.contactInfo?.address?.[0] || (businessQuery ? businessQuery.split(",").slice(1).join(",").trim() : "");
    try {
      braveData = await searchBusinessWithBrave(
        braveName,
        braveLocation || undefined,
        site?.businessType || undefined
      );
      if (braveData.description && !business?.description && !site?.pages[0]?.metaDescription) {
        console.log(`   📝 Using Brave search description`);
      }
    } catch (error) {
      console.log(`   ⚠️ Brave Search: ${(error as Error).message}`);
    }

    // Keep local Apache vhost template aligned with the current generated site.
    console.log("\n" + "=".repeat(50));
    console.log("  PHASE 1d: Sync Local Apache Vhost Template");
    console.log("=".repeat(50));
    const vhostTemplateSpinner = spinner();
    vhostTemplateSpinner.start("Updating cli/apache-vhost.conf with current subdomain...");
    try {
      const localVhostPath = path.join(outputDir, "cli", "apache-vhost.conf");
      const syncResult = await syncLocalApacheVhostTemplate({
        filePath: localVhostPath,
        subdomain,
        parentDomain: "alexawebservers.com",
        dryRun: !!options.dryRun,
      });
      if (syncResult.updated) {
        vhostTemplateSpinner.stop(`✅ Local vhost template ${options.dryRun ? "would be updated" : "updated"}`);
      } else {
        vhostTemplateSpinner.stop("✅ Local vhost template already up to date");
      }
    } catch (error) {
      vhostTemplateSpinner.stop(`⚠️  Local vhost template sync skipped: ${(error as Error).message}`);
    }

    // Phase 2: Create Site in DB
    console.log("\n" + "=".repeat(50));
    console.log("  PHASE 2: Creating Site in Database");
    console.log("=".repeat(50));

    // Determine effective business type early (used by DB creation, photos, theme)
    const nameBusinessType = guessTypeFromName(rawName);
    const mapsType = (business as any)?.categories?.[0];
    const effectiveType = site?.businessType && site.businessType !== "other"
      ? site.businessType
      : nameBusinessType || (mapsType && mapsType !== "business" ? mapsType : "other");
    console.log(`   🏷️  Business type: ${effectiveType}`);

    let siteId = 0;
    const siteSpinner = spinner();

    if (options.seed !== false) {
      siteSpinner.start("Creating site record...");
      try {
        const { db } = await import("@/db");
        const { sites } = await import("@/db/schema");
        const { eq } = await import("drizzle-orm");

        // Check if site already exists
        const existing = await db
          .select()
          .from(sites)
          .where(eq(sites.slug, slug))
          .limit(1)
          .then((r) => r[0]);

        if (existing) {
          siteId = existing.id;
          await db
            .update(sites)
            .set({
              name: business?.name || rawName,
              description: business?.description || site?.pages[0]?.metaDescription || "",
              businessType: effectiveType,
              updatedAt: new Date().toISOString(),
            })
            .where(eq(sites.id, siteId));
          siteSpinner.stop(`✅ Site updated: ${slug} (ID: ${siteId})`);
        } else {
          const result = await db.insert(sites).values({
            slug,
            name: business?.name || rawName,
            subdomain: slug,
            domain: subdomain,
            description: business?.description || site?.pages[0]?.metaDescription || "",
            businessType: effectiveType,
            themeConfig: {
              primaryColor: site?.colorPalette[0] || "#3b82f6",
              secondaryColor: site?.colorPalette[1] || "#6b7280",
              accentColor: site?.colorPalette[2] || "#f9fafb",
              fontFamily: "Inter",
              layout: "centered",
            },
          }).returning({ id: sites.id });
          siteId = result[0].id;
          siteSpinner.stop(`✅ Site created: ${slug} (ID: ${siteId})`);
        }
      } catch (error) {
        siteSpinner.stop(`❌ Site creation failed: ${(error as Error).message}`);
        outro("Aborting.");
        process.exit(1);
      }
    }

    // Phase 3: Scrape Photos
    console.log("\n" + "=".repeat(50));
    console.log("  PHASE 3: Scraping Photos");
    console.log("=".repeat(50));

    let photos: Awaited<ReturnType<typeof scrapePhotos>> = [];
    const photoSpinner = spinner();
    photoSpinner.start("Collecting photos from website/Maps/Unsplash...");
    try {
      photos = await scrapePhotos(
        site,
        business,
        effectiveType,
        braveName,
        braveLocation
      );
      photoSpinner.stop(`✅ ${photos.length} photos collected`);
      if (photos.length > 0) {
        console.log(`   📸 Hero: ${photos[0].localPath}`);
        if (photos[1]) console.log(`   📸 About: ${photos[1].localPath}`);
      }
    } catch (error) {
      photoSpinner.stop(`⚠️  Photo scraping: ${(error as Error).message}`);
    }

    // Phase 4: Generate Theme
    console.log("\n" + "=".repeat(50));
    console.log("  PHASE 4: Generating Theme");
    console.log("=".repeat(50));

    // Determine which pages will be seeded, so nav links are accurate
    const willHaveBusiness = !!(business || businessQuery);
    const pageSlugs: { slug: string; label: string }[] = [
      { slug: "home", label: "Home" },
    ];
    if (willHaveBusiness) {
      pageSlugs.push({ slug: "about", label: "About" },
        { slug: "services", label: "Services" },
        { slug: "contact", label: "Contact" });
    } else {
      pageSlugs.push({ slug: "about", label: "About" },
        { slug: "contact", label: "Contact" });
    }
    // Blog is always available via the /blog route

    const themeSpinner = spinner();
    themeSpinner.start("Creating business-specific theme with AI-quality copy...");

    try {
      const themeConfig = await generateTheme(site, business, outputDir, photos, pageSlugs, effectiveType as any);
      themeSpinner.stop(`✨ Theme generated: ${themeConfig.name} (${themeConfig.businessType})`);
    } catch (error) {
      themeSpinner.stop(`❌ Theme generation failed: ${(error as Error).message}`);
    }

    // Phase 4b: Optional WordPress post-generation actions
    if (isWordPressOutput && !options.dryRun && (options.wpAiFinalBuild || options.wpPhase2Apache)) {
      console.log("\n" + "=".repeat(50));
      console.log("  PHASE 4b: WordPress Post-Generation");
      console.log("=".repeat(50));

      if (options.wpPhase2Apache) {
        if (!options.wpApachePath) {
          console.log("   ⚠️  --wp-apache-path is required with --wp-phase2-apache");
        } else {
          const wpAiSpinner = spinner();
          wpAiSpinner.start("Running wp:ai-phase2-apache...");
          try {
            const sudoFlag = options.wpUseSudo ? " --use-sudo" : "";
            const wpUrlFlag = options.wpUrl ? ` --wp-url '${String(options.wpUrl).replace(/'/g, `'"'"'`)}'` : "";
            const cmd = `npx tsx -r dotenv/config scripts/wp-clone.ts wp:ai-phase2-apache --slug ${slug} --wp-path '${String(options.wpApachePath).replace(/'/g, `'"'"'`)}'${wpUrlFlag}${sudoFlag}`;
            const out = execSync(cmd, { encoding: "utf-8", cwd: outputDir, timeout: 180000 });
            wpAiSpinner.stop("✅ Apache WordPress Phase 2 applied");
            const lastLines = out.trim().split("\n").slice(-12).join("\n");
            console.log(`   ${lastLines}`);
          } catch (error: any) {
            wpAiSpinner.stop(`⚠️  Apache Phase 2 failed: ${(error as Error).message}`);
            const details = `${error?.stdout || ""}${error?.stderr || ""}`.trim();
            if (details) console.log(details.split("\n").slice(-18).join("\n"));
          }
        }
      }

      if (options.wpAiFinalBuild) {
        const wpAiSpinner = spinner();
        wpAiSpinner.start("Running wp:ai-final-build...");
        try {
          const cmd = `npx tsx -r dotenv/config scripts/wp-clone.ts wp:ai-final-build --slug ${slug}`;
          const out = execSync(cmd, { encoding: "utf-8", cwd: outputDir, timeout: 180000 });
          wpAiSpinner.stop("✅ WordPress AI final build complete");
          const lastLines = out.trim().split("\n").slice(-8).join("\n");
          console.log(`   ${lastLines}`);
        } catch (error: any) {
          wpAiSpinner.stop(`⚠️  WordPress AI final build failed: ${(error as Error).message}`);
          const details = `${error?.stdout || ""}${error?.stderr || ""}`.trim();
          if (details) console.log(details.split("\n").slice(-12).join("\n"));
        }
      }
    }

    // Phase 5: Seed CMS
    if (options.seed !== false && siteId > 0) {
      console.log("\n" + "=".repeat(50));
      console.log("  PHASE 5: Seeding CMS Content");
      console.log("=".repeat(50));

      const seedSpinner = spinner();
      seedSpinner.start("Populating CMS with content...");

      try {
        const result = await seedSite(site, business, siteId, braveData);
        seedSpinner.stop(`✅ CMS seeded: ${result.pagesCreated} pages created for site ${slug}`);

        if (site || business) {
          const name = business?.name || site?.businessName || rawName;
          console.log(`\n📋 Site Summary:`);
          console.log(`   Name: ${name}`);
          console.log(`   Pages: ${result.pagesCreated}`);
          console.log(`   Rating: ${business?.rating ? `${business.rating}/5 ⭐` : "—"}`);
          console.log(`   Contact: ${business?.phone || site?.pages[0]?.contactInfo.phone[0] || "—"}`);
        }
      } catch (error) {
        seedSpinner.stop(`❌ Seeding failed: ${(error as Error).message}`);
      }
    }

    // Phase 6: Virtualmin + Apache Setup
    if (doDeploy) {
      console.log("\n" + "=".repeat(50));
      console.log("  PHASE 6: Virtualmin Subdomain Setup");
      console.log("=".repeat(50));

      const deploySpinner = spinner();

      try {
        deploySpinner.start("Creating Virtualmin virtual server...");

        // Generate a unique short Linux username from the slug
        // Max 8 chars, alphanumeric, starting with a letter
        const rawUser = slug
          .replace(/[^a-z0-9]/g, "")
          .replace(/^[0-9]+/, "")
          .substring(0, 8);
        // Ensure it starts with a letter
        const vmUser = /^[a-z]/.test(rawUser) ? rawUser : "s" + rawUser;
        const vmPass = generatePassword();

        // Create the Virtualmin virtual server for the subdomain
        // This creates a proper Unix user with its own home dir, FTP, email, etc.
        // Then we overwrite the Apache vhost to reverse-proxy to port 3100
        const createCmd = `sudo virtualmin create-domain --domain ${subdomain} --parent alexawebservers.com --user ${vmUser} --pass '${vmPass}' --dir --webmin 2>&1`;
        
        if (options.dryRun) {
          console.log(`   [DRY RUN] Would run: ${createCmd}`);
          console.log(`   [DRY RUN] User: ${vmUser}, Password: ${vmPass}`);
        } else {
          try {
            const output = execSync(createCmd, { timeout: 30000, encoding: "utf-8" });
            console.log(`   ✓ Virtualmin sub-server created`);
            console.log(`   👤 User: ${vmUser}`);
            console.log(`   🔑 Password: ${vmPass}`);
          } catch (vmError: any) {
            const vmOut = (vmError.stdout || "") + (vmError.stderr || "");
            if (vmOut.includes("already exists") || vmError.message?.includes("already exists")) {
              console.log(`   ✓ Sub-server already exists (updating vhost only)`);
              // Look up existing user for this domain
              try {
                const existingUser = execSync(
                  `sudo virtualmin list-domains --domain ${subdomain} --name-only 2>/dev/null | head -1`,
                  { encoding: "utf-8", timeout: 5000 }
                ).trim();
                if (existingUser) console.log(`   👤 Existing user: ${existingUser}`);
              } catch { /* ignore */ }
            } else if (vmOut.includes("make no sense") || vmOut.includes("--unix")) {
              console.log(`   ⚠️  Virtualmin command syntax issue: ${vmError.message}`);
              console.log(`   ℹ️  Falling back to manual Apache vhost only`);
            } else {
              console.log(`   ⚠️  Virtualmin: ${vmError.message || "domain creation issue"}`);
              console.log(`   ℹ️  Continuing with Apache vhost setup...`);
            }
          }
        }

        deploySpinner.message("Configuring Apache reverse proxy...");

        // Create Apache proxy config for this specific subdomain
        // Docker container will serve on a rotating port (updated in Phase 8)
        const vhostContent = `<VirtualHost *:80>
    ServerName ${subdomain}
    UseCanonicalName Off
    ProxyRequests Off
    ProxyPreserveHost On
    ProxyPass / http://127.0.0.1:3100/
    ProxyPassReverse / http://127.0.0.1:3100/
    ErrorLog /var/log/apache2/rake-cms-${slug}-error.log
    CustomLog /var/log/apache2/rake-cms-${slug}-access.log combined
RewriteEngine on
RewriteCond %{SERVER_NAME} =${subdomain}
RewriteRule ^ https://%{SERVER_NAME}%{REQUEST_URI} [END,NE,R=permanent]
</VirtualHost>
<VirtualHost *:443>
    ServerName ${subdomain}
    UseCanonicalName Off
    ProxyRequests Off
    ProxyPreserveHost On
    SSLEngine on
    # Docker container serves static files — no separate Alias needed
    ProxyPass / http://127.0.0.1:3100/
    ProxyPassReverse / http://127.0.0.1:3100/
    # Serve media directly (images, uploads) to avoid Docker overlay overhead
    Alias /media "${outputDir}/public/media"
    <Directory "${outputDir}/public/media">
        Require all granted
    </Directory>
    ProxyPass /media !
    SSLCertificateFile /etc/letsencrypt/live/alexawebservers.com/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/alexawebservers.com/privkey.pem
    Include /etc/letsencrypt/options-ssl-apache.conf
    ErrorLog /var/log/apache2/rake-cms-${slug}-error.log
    CustomLog /var/log/apache2/rake-cms-${slug}-access.log combined
</VirtualHost>`;

        if (options.dryRun) {
          console.log(`   [DRY RUN] Would write Apache vhost for ${subdomain}`);
        } else {
          // Write to temp file, then sudo cp (avoids heredoc permission issues)
          const tmpFile = `/tmp/rake-cms-vhost-${slug}.conf`;
          const fs = await import("fs/promises");
          await fs.writeFile(tmpFile, vhostContent, "utf-8");
          execSync(`sudo mv ${tmpFile} /etc/apache2/sites-available/${subdomain}.conf`, { timeout: 5000, encoding: "utf-8" });
          execSync(`sudo a2ensite ${subdomain}.conf 2>&1`, { timeout: 10000, encoding: "utf-8" });
          execSync(`sudo systemctl reload apache2 2>&1`, { timeout: 15000, encoding: "utf-8" });
          console.log(`   ✓ Apache vhost enabled and reloaded`);

          // Extend Let's Encrypt cert to include this subdomain
          try {
            console.log(`   🔐 Adding ${subdomain} to Let's Encrypt cert...`);
            execSync(
              `sudo certbot certonly --apache --non-interactive --cert-name alexawebservers.com --expand -d alexawebservers.com,www.alexawebservers.com,admin.alexawebservers.com,mail.alexawebservers.com,webmail.alexawebservers.com,mario-viajes.alexawebservers.com,${subdomain} 2>&1`,
              { timeout: 30000, encoding: "utf-8" }
            );
            console.log(`   ✓ SSL cert updated for ${subdomain}`);
          } catch (certError: any) {
            console.log(`   ⚠️  Certbot: ${certError.message || "cert update failed — HTTPS may not work"}`);
            console.log(`   ℹ️  Run manually: sudo certbot certonly --apache --cert-name alexawebservers.com --expand -d alexawebservers.com,www.alexawebservers.com,admin.alexawebservers.com,mail.alexawebservers.com,webmail.alexawebservers.com,mario-viajes.alexawebservers.com,${subdomain}`);
          }
        }

        deploySpinner.stop(`✅ Subdomain ready: https://${subdomain}`);

      } catch (error: any) {
        deploySpinner.stop(`❌ Deployment failed: ${(error as Error).message}`);
        console.log("   Continuing with build...");
      }
    }

    // Phase 7: Build Next.js App + Docker Image
    console.log("\\n" + "=".repeat(50));
    console.log("  PHASE 7: Build Next.js + Docker Image");
    console.log("=".repeat(50));

    if (options.build !== false) {
      const buildSpinner = spinner();
      buildSpinner.start("Building Next.js...");
      try {
        const buildOutput = execSync("npm run build 2>&1", {
          timeout: 120000,
          encoding: "utf-8",
          cwd: outputDir,
        });
        const lines = buildOutput.trim().split("\n");
        const summary = lines.slice(-5).join("\n");
        buildSpinner.stop("✅ Build complete");
        console.log(`   ${summary}`);

        // Build Docker image
        const dockerSpinner = spinner();
        dockerSpinner.start("Building Docker image...");
        try {
          const dockerBuild = execSync(
            `sudo docker build -t rake-cms:latest -t rake-cms:${slug}-${Date.now()} ${outputDir} 2>&1`,
            { timeout: 180000, encoding: "utf-8" }
          );
          dockerSpinner.stop("✅ Docker image built");
          console.log(`   Image: rake-cms:latest (${(dockerBuild.match(/Successfully built ([a-f0-9]+)/)?.[1] || "").substring(0, 12)}...)`);
        } catch (dockerErr: any) {
          dockerSpinner.stop(`❌ Docker build failed: ${(dockerErr as Error).message}`);
          throw dockerErr;
        }
      } catch (error: any) {
        buildSpinner.stop(`❌ Build failed: ${(error as Error).message}`);
        throw error;
      }
    }

    // Phase 8: Docker Rolling Deploy
    if (options.build !== false) {
      console.log("\\n" + "=".repeat(50));
      console.log("  PHASE 8: Docker Rolling Deploy");
      console.log("=".repeat(50));

      let deployPort = 3100;
      const deploySpinner = spinner();
      deploySpinner.start("Deploying Docker container...");

      try {
        // ─── Port rotation ───
        const PORT_FILE = "/tmp/rake-cms-active-port";
        const PORT_START = 3101;
        const PORT_END = 3105;
        let lastPort = PORT_START;
        try {
          lastPort = parseInt(require("fs").readFileSync(PORT_FILE, "utf-8").trim(), 10);
        } catch { /* no file yet — start at PORT_START */ }
        const newPort = lastPort >= PORT_END ? PORT_START : lastPort + 1;
        deployPort = newPort;

        const imageName = "rake-cms:latest";
        const containerName = `rake-cms-${newPort}`;

        // Stop old container
        const oldContainerName = `rake-cms-${lastPort}`;
        try {
          execSync(`sudo docker stop ${oldContainerName} 2>/dev/null || true`, { timeout: 10000 });
          execSync(`sudo docker rm ${oldContainerName} 2>/dev/null || true`, { timeout: 5000 });
          console.log(`   🛑 Stopped old container: ${oldContainerName}`);
        } catch { /* no old container — ok */ }

        // Start new container
        const runCmd = [
          `sudo docker run -d`,
          `--name ${containerName}`,
          `--restart unless-stopped`,
          `-p 127.0.0.1:${newPort}:3000`,
          `-v ${outputDir}/.env:/app/.env:ro`,
          `-v ${outputDir}/public/media:/app/public/media`,
          imageName,
        ].join(" ");

        const containerId = execSync(runCmd, { timeout: 30000, encoding: "utf-8" }).trim().substring(0, 12);
        console.log(`   🐳 Started: ${containerName} (${containerId}) on port ${newPort}`);

        // Wait for health
        deploySpinner.message("Waiting for container to be ready...");
        let healthy = false;
        for (let i = 0; i < 12; i++) {
          try {
            const code = execSync(
              `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:${newPort}/`,
              { timeout: 3000, encoding: "utf-8" }
            ).trim();
            if (code === "200") { healthy = true; break; }
          } catch { /* not ready yet */ }
          execSync(`sleep 2`, { timeout: 5000 });
        }

        if (!healthy) {
          throw new Error(`Container never became healthy on port ${newPort}`);
        }
        console.log(`   ✅ Container healthy on port ${newPort}`);

        // ─── Verify chunk hashes ───
        try {
          const freshHtml = execSync(`curl -s http://127.0.0.1:${newPort}/`, { timeout: 5000, encoding: "utf-8" });
          const cssRefs = [...freshHtml.matchAll(/href="(\/_next\/static\/chunks\/[^"]*\.css)"/g)].map(m => m[1]);
          const jsRefs = [...freshHtml.matchAll(/src="(\/_next\/static\/chunks\/[^"]*\.js)"/g)].map(m => m[1]);
          const refs = [...cssRefs, ...jsRefs];
          // With Docker, Next.js serves its own static files — no need to check disk
          console.log(`   ✅ ${refs.length} chunk references in HTML`);
        } catch (hashErr: any) {
          console.log(`   ⚠️  Hash check skipped: ${hashErr.message}`);
        }

        // ─── Update Apache vhost to proxy to new port ───
        // Read existing vhost, update the ProxyPass port
        const vhostPath = `/etc/apache2/sites-available/${subdomain}.conf`;
        try {
          const vhostContent = require("fs").readFileSync(vhostPath, "utf-8");
          // Update all ProxyPass/ProxyPassReverse directives to new port
          const updatedVhost = vhostContent
            .replace(/127\.0\.0\.1:\d+/g, `127.0.0.1:${newPort}`)
            // Remove /_next/static Alias — Dockerized Next.js serves its own static files
            .replace(/\n\s*# Serve Next.js static files directly.*\n.*\n.*\n.*\n.*ProxyPass \/_next\/static !\n/g, "\n");
          require("fs").writeFileSync("/tmp/rake-cms-vhost-updated.conf", updatedVhost, "utf-8");
          execSync(`sudo mv /tmp/rake-cms-vhost-updated.conf ${vhostPath}`, { timeout: 5000 });
          execSync(`sudo systemctl reload apache2 2>&1`, { timeout: 15000 });
          console.log(`   🔄 Apache vhost updated → port ${newPort}`);
        } catch (vhostErr: any) {
          console.log(`   ⚠️  Apache vhost update: ${(vhostErr as Error).message}`);
          console.log(`   ℹ️  Container still running on port ${newPort} — update Apache manually`);
        }

        // Save current port for next deploy
        require("fs").writeFileSync(PORT_FILE, String(newPort), "utf-8");

        deploySpinner.stop(`✅ Rolling deploy complete: port ${newPort}${lastPort !== newPort ? ` (was ${lastPort})` : ""}`);

        // ─── Clean up old Docker images ───
        try {
          const pruned = execSync(`sudo docker image prune -f --filter "until=24h" 2>&1`, { timeout: 15000, encoding: "utf-8" }).trim();
          const reclaimed = pruned.match(/Total reclaimed space: ([^\n]+)/)?.[1] || "—";
          if (pruned.includes("Total reclaimed space")) {
            console.log(`   🧹 Old images pruned (reclaimed: ${reclaimed})`);
          } else {
            console.log(`   🧹 No stale images to prune`);
          }
        } catch { /* prune is best-effort */ }
      } catch (error: any) {
        deploySpinner.stop(`❌ Docker deploy failed: ${(error as Error).message}`);
      }

      console.log("\n" + "=".repeat(50));
      console.log("  PHASE 9: Verifying Deployment");
      console.log("=".repeat(50));

      const verifySpinner = spinner();
      verifySpinner.start("Checking all routes return 200...");

      try {
        const { verifyDeployment } = await import("../../scripts/verify-deploy");
        const allSlugs = pageSlugs.map((p) => p.slug);
        // Use the Docker container port if available, otherwise fall back to 3100
        const verifyPort = deployPort;
        const result = await verifyDeployment(
          subdomain,
          allSlugs,
          deployPort,
          business?.name || site?.businessName || rawName
        );
        verifySpinner.stop(result.pass ? "✅ All checks passed" : "❌ Some checks failed");

        let passCount = 0;
        let failCount = 0;
        for (const check of result.checks) {
          if (check.status === "pass") {
            passCount++;
            console.log(`   ✅ ${check.name}: ${check.detail}`);
          } else {
            failCount++;
            console.log(`   ❌ ${check.name}: ${check.detail}`);
          }
        }
        console.log(`   📊 ${passCount} passed, ${failCount} failed (${result.duration}ms)`);

        if (!result.pass) {
          console.log("\n   ⚠️  Some checks failed. Review the output above.");
        }
      } catch (error: any) {
        verifySpinner.stop(`⚠️  Verification skipped: ${(error as Error).message}`);
      }
    }

    // Phase 10: Crawl validation (Playwright)
    let crawlValidationPassed = false;
    if (options.crawlTest !== false) {
      console.log("\n" + "=".repeat(50));
      console.log("  PHASE 10: Playwright Crawl Validation");
      console.log("=".repeat(50));

      const crawlBaseUrl = process.env.CRAWL_BASE_URL
        || (doDeploy ? `https://${subdomain}` : "http://localhost:3000");
      const expectedBusinessText = business?.name || site?.businessName || rawName;

      const crawlSpinner = spinner();
      crawlSpinner.start(`Running crawl validation against ${crawlBaseUrl}...`);
      try {
        runPostDeployCrawlValidation({
          outputDir,
          crawlBaseUrl,
          expectedBusinessText,
        });
        crawlValidationPassed = true;
        crawlSpinner.stop("✅ Crawl validation passed");
      } catch (error: any) {
        crawlValidationPassed = false;
        crawlSpinner.stop(`❌ Crawl validation failed: ${(error as Error).message}`);
      }
    } else {
      console.log("\n" + "=".repeat(50));
      console.log("  PHASE 10: Playwright Crawl Validation");
      console.log("=".repeat(50));
      console.log("   ⏭️  Skipped (--no-crawl-test)");
    }

    // Final summary
    console.log("\n" + "=".repeat(50));
    console.log("  ✅ RAPID DEPLOY COMPLETE");
    console.log("=".repeat(50));
    console.log("");
    console.log("  📊 What was done:");
    console.log(`     ${site ? "✓" : " "} Website scraped: ${site?.homepageUrl || "—"}`);
    console.log(`     ${business ? "✓" : " "} Business data: ${business?.name || "—"}`);
    console.log(`     ${options.seed !== false ? "✓" : " "} Site created in DB: ${options.seed !== false ? `${slug} (ID: ${siteId || "—"})` : "skipped (--no-seed)"}`);
    console.log(`     ✓ Theme generated`);
    console.log(`     ${options.seed !== false ? "✓" : " "} Content seeded to CMS${options.seed !== false ? "" : " (skipped)"}`);
    console.log(`     ${options.build !== false ? "✓" : " "} Build complete${options.build !== false ? "" : " (skipped --no-build)"}`);
    console.log(`     ${options.crawlTest !== false ? (crawlValidationPassed ? "✓" : "✗") : " "} Crawl validation${options.crawlTest !== false ? (crawlValidationPassed ? "" : " (failed)") : " (skipped --no-crawl-test)"}`);
    if (doDeploy) {
      console.log(`     ✓ Subdomain: https://${subdomain}`);
    }
    console.log("");
    console.log("  💡 Next steps:");
    console.log(`     1. Visit https://${subdomain} — View the live site`);
    console.log(`     2. Visit https://${subdomain}/admin — Login to admin panel`);
    console.log("     3. Customize theme at components/theme/");
    console.log("");

    outro(`Site ready at https://${subdomain} 🎉`);
  });

/**
 * Guess business type from a business name string.
 * Used as fallback when website/Maps detection returns "other".
 */
function guessTypeFromName(name: string): string | null {
  const lower = name.toLowerCase();
  const restaurant = ["grill", "restaurant", "cafe", "bistro", "pizza", "sushi", "steakhouse", "bbq", "bar", "pub", "churrascaria", "rodizio", "diner", "bakery", "brasserie"];
  const retail = ["store", "shop", "boutique", "market", "mart", "outlet", "mall"];
  const travel = ["travel", "viajes", "viaje", "turismo", "tour", "excursion", "vacation", "holiday", "cruise", "tours", "trips", "agency"];
  const service = ["service", "repair", "cleaning", "salon", "spa", "barber", "laundry", "taxi", "kart", "karting", "circuit", "racing", "track"];
  const healthcare = ["clinic", "doctor", "dental", "dentist", "hospital", "medical", "pharmacy", "care"];
  const education = ["school", "academy", "college", "university", "institute", "center", "centre", "kindergarten", "preschool"];
  const professional = ["law", "legal", "attorney", "accounting", "consulting", "insurance", "financial", "broker", "realty"];
  const construction = ["construction", "building", "contractor", "renovation", "roofing", "plumbing", "electrical", "paving"];
  const tech = ["tech", "software", "digital", "it ", "computer", "web", "development", "app ", "saas", "hosting", "cloud"];
  const creative = ["studio", "design", "photography", "art", "creative", "media", "production", "film"];
  const realEstate = ["real estate", "property", "realtor", "homes", "apartments", "rentals", "mortgage"];

  for (const kw of restaurant) if (lower.includes(kw)) return "restaurant";
  for (const kw of retail) if (lower.includes(kw)) return "retail";
  for (const kw of travel) if (lower.includes(kw)) return "travel";
  for (const kw of service) if (lower.includes(kw)) return "service";
  for (const kw of healthcare) if (lower.includes(kw)) return "healthcare";
  for (const kw of education) if (lower.includes(kw)) return "education";
  for (const kw of professional) if (lower.includes(kw)) return "professional";
  for (const kw of construction) if (lower.includes(kw)) return "construction";
  for (const kw of tech) if (lower.includes(kw)) return "technology";
  for (const kw of creative) if (lower.includes(kw)) return "creative";
  for (const kw of realEstate) if (lower.includes(kw)) return "real-estate";
  return null;
}

async function syncLocalApacheVhostTemplate(params: {
  filePath: string;
  subdomain: string;
  parentDomain: string;
  dryRun: boolean;
}): Promise<{ updated: boolean }> {
  const { filePath, subdomain, parentDomain, dryRun } = params;
  const current = await fs.readFile(filePath, "utf-8");

  const updated = current
    .replace(/(ServerName\s+)([^\s\n]+)/g, `$1${subdomain}`)
    .replace(/(ServerAlias\s+)([^\n]+)/g, `$1*.${parentDomain}`);

  if (updated === current) {
    return { updated: false };
  }

  if (!dryRun) {
    await fs.writeFile(filePath, updated, "utf-8");
  }

  return { updated: true };
}

function runPostDeployCrawlValidation(params: {
  outputDir: string;
  crawlBaseUrl: string;
  expectedBusinessText: string;
}): void {
  const { outputDir, crawlBaseUrl, expectedBusinessText } = params;
  const existingTexts = process.env.CRAWL_EXPECT_TEXTS;
  const mergedExpectedTexts = existingTexts
    ? `${existingTexts}||${expectedBusinessText}`
    : expectedBusinessText;

  const env = {
    ...process.env,
    CRAWL_BASE_URL: crawlBaseUrl,
    CRAWL_EXPECT_TEXTS: mergedExpectedTexts,
    CRAWL_REQUIRE_NON_PLACEHOLDER: process.env.CRAWL_REQUIRE_NON_PLACEHOLDER ?? "false",
  };

  execSync("npm run test:e2e:crawl", {
    cwd: outputDir,
    stdio: "inherit",
    env,
    timeout: 300000,
  });
}
