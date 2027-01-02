# RSale Licensing, Editions & Trademark Policy

RSale is dual-licensed by **CreditBird Technology Co., Ltd.** (`https://creditbirdtech.com`).

## 1. Open Source Edition — GNU AGPL-3.0 (Free)

All source code in this repository is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — see [`LICENSE`](LICENSE).

- **Self-building from source is free:** When compiled from source without a configured Supabase auth backend (`VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` unset, or packaged locally with `RUSTSALE_DEV_BUILD=1`), the startup Google sign-in gate stays **disabled** and the full local-first application runs directly.
- **Network copyleft (AGPL-3.0 Section 13):** If you modify RSale and redistribute it or run a modified version over a network (for example, hosting a multi-user or SaaS service built on `rsale-headless` / `rsale-daemon`), you must make the complete corresponding source code of your modifications available under AGPL-3.0 — unless you hold a Commercial License from CreditBird.

## 2. Official Prebuilt Releases (Free — Google Sign-In)

For end users and sales teams who prefer ready-to-install packages instead of compiling Rul, NSH, and native dependencies from source, CreditBird publishes **Official Prebuilt Releases** (`.deb`, `.rpm`, Arch `.pkg.tar.zst`, and official packaged updates/relay infrastructure):

- **Cost & access:** **Free** — simply sign in with a **Google account** inside the official build (no membership subscription, no payment, and no device-count paywall).
- **Support scope:** Self-service official builds and community support via GitHub Issues/Discussions. Private 1-on-1 technical support or custom integration is **not** included in the free official release tier.

## 3. Commercial & Enterprise License

A separate **Commercial License** from CreditBird is available if you need any of the following:

- Modifying RSale and distributing or hosting it as a **closed-source / proprietary** product or SaaS without AGPL-3.0 source disclosure obligations.
- **White-labeling** or embedding RSale inside a commercial product.
- Dedicated SLA support, custom ERP/TMS/workflow integration, or private on-premise deployment.

To request a Commercial or Enterprise License, contact CreditBird via **[creditbirdtech.com](https://creditbirdtech.com)**.

## 4. Trademarks

The **RSale** and **CreditBird** names, logos, and icons (`packaging/linux/rsale.png` and related brand assets) are trademarks of **CreditBird Technology Co., Ltd.** The AGPL-3.0 license applies to the source code and does **not** grant permission to use RSale or CreditBird trademarks to endorse or brand third-party forks, redistributed packages, or hosted services.
