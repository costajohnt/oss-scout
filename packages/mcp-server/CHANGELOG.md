# Changelog

## [0.13.3](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.13.2...mcp-server-v0.13.3) (2026-12-08)


### Bug Fixes

* **deps:** clear high/critical audit findings ([#392](https://github.com/costajohnt/oss-scout/issues/392)) ([738df99](https://github.com/costajohnt/oss-scout/commit/738df995c82b3d3febc51aa0b1bc41c0d48044c3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @oss-scout/core bumped to 1.14.3

## [0.13.2](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.13.1...mcp-server-v0.13.2) (2026-11-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @oss-scout/core bumped to 1.14.2

## [0.13.1](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.13.0...mcp-server-v0.13.1) (2026-10-28)


### Bug Fixes

* **deps:** bump zod to 4.6.7 and body-parser to 2.4.0 for high advisories ([#365](https://github.com/costajohnt/oss-scout/issues/365)) ([1cb8a99](https://github.com/costajohnt/oss-scout/commit/1cb8a9958c1672ac67c6d4140d90bc66c83e846a))

## [0.13.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.12.2...mcp-server-v0.13.0) (2026-10-17)


### Features

* **search:** add a full search that runs every strategy in one run ([#362](https://github.com/costajohnt/oss-scout/issues/362)) ([171a766](https://github.com/costajohnt/oss-scout/commit/171a766fec908c246b975fef0b27876faa86b075))

## [0.12.2](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.12.1...mcp-server-v0.12.2) (2026-10-10)


### Bug Fixes

* **deps:** patch transitive security advisories ([#360](https://github.com/costajohnt/oss-scout/issues/360)) ([96804bf](https://github.com/costajohnt/oss-scout/commit/96804bf0b171f5f42cd0cf63551c27627a2db294))

## [0.12.1](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.12.0...mcp-server-v0.12.1) (2026-10-10)


### Bug Fixes

* **deps:** bump @modelcontextprotocol/sdk to 1.32.1 and express to 5.3.0 to clear the high and critical production audit advisories ([a91d0f7](https://github.com/costajohnt/oss-scout/commit/a91d0f7cd42f4630b6af7dc737fb0e0fdb2f56a0))
* **mcp:** checkpoint dirty state when the search tool fails ([582f8ca](https://github.com/costajohnt/oss-scout/commit/582f8ca9a30003b16d4ea216561d69d2c47fbd8e))

## [0.12.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.11.0...mcp-server-v0.12.0) (2026-09-19)


### Features

* make the skip list permanent and route vetter-rejected issues into it ([#345](https://github.com/costajohnt/oss-scout/issues/345)) ([9af51ab](https://github.com/costajohnt/oss-scout/commit/9af51ab9cea06a99d522cdc9441a69840b6f9d36)), closes [#343](https://github.com/costajohnt/oss-scout/issues/343)

## [0.11.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.10.2...mcp-server-v0.11.0) (2026-08-11)


### Features

* add orgs search phase targeting preferredOrgs ([#322](https://github.com/costajohnt/oss-scout/issues/322)) ([ea594c1](https://github.com/costajohnt/oss-scout/commit/ea594c12bb4d81b701bac9ff424bee5dc87057c4))

## [0.10.2](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.10.1...mcp-server-v0.10.2) (2026-08-07)


### Bug Fixes

* address all 15 findings from the round-2 audit ([3ecfcf0](https://github.com/costajohnt/oss-scout/commit/3ecfcf0b74b073568c83d0f685a42809be8e6527))
* address all 15 findings from the round-2 audit ([#318](https://github.com/costajohnt/oss-scout/issues/318)) ([3ecfcf0](https://github.com/costajohnt/oss-scout/commit/3ecfcf0b74b073568c83d0f685a42809be8e6527))
* **mcp:** raise search maxResults cap to 100 ([6b0863c](https://github.com/costajohnt/oss-scout/commit/6b0863c251d6534d420f4e482cbd6dc7388a458e)), closes [#317](https://github.com/costajohnt/oss-scout/issues/317)

## [0.10.1](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.10.0...mcp-server-v0.10.1) (2026-08-07)


### Bug Fixes

* address all 27 findings from the 2026-08-07 repository audit ([9fd4e70](https://github.com/costajohnt/oss-scout/commit/9fd4e705de9f38c9ae4a3d73c33d48b1baa2ff27))
* address all 27 findings from the 2026-08-07 repository audit ([#301](https://github.com/costajohnt/oss-scout/issues/301)) ([9fd4e70](https://github.com/costajohnt/oss-scout/commit/9fd4e705de9f38c9ae4a3d73c33d48b1baa2ff27))
* **mcp:** tighten tool schemas and error messages ([d76ebaf](https://github.com/costajohnt/oss-scout/commit/d76ebafd8760d91b84686b9e5270f1873c068aa4)), closes [#295](https://github.com/costajohnt/oss-scout/issues/295)
* **packaging:** put types first in conditional exports; drop dangling sourcemap ([f84d911](https://github.com/costajohnt/oss-scout/commit/f84d9117f47471ae3513de211480c2b738965474)), closes [#280](https://github.com/costajohnt/oss-scout/issues/280)

## [0.10.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.9.0...mcp-server-v0.10.0) (2026-06-12)


### Features

* **personalization:** implement avoidRepos and boostIssueTypes ([#168](https://github.com/costajohnt/oss-scout/issues/168)) ([#239](https://github.com/costajohnt/oss-scout/issues/239)) ([1f24ea8](https://github.com/costajohnt/oss-scout/commit/1f24ea8cb739025099ce992ebd5ecc8a12634678))


### Bug Fixes

* **mcp:** surface checkpoint persistence failures in search/features/config-set ([#212](https://github.com/costajohnt/oss-scout/issues/212)) ([#234](https://github.com/costajohnt/oss-scout/issues/234)) ([10a959e](https://github.com/costajohnt/oss-scout/commit/10a959eb972b37a811c5c43721f80b855b538c15))

## [0.9.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.8.0...mcp-server-v0.9.0) (2026-06-11)


### Features

* sync command to reconcile tracked open PRs ([#164](https://github.com/costajohnt/oss-scout/issues/164)) ([#231](https://github.com/costajohnt/oss-scout/issues/231)) ([e56990b](https://github.com/costajohnt/oss-scout/commit/e56990b87b8b093401bfa8728d8e41253c550823))


### Bug Fixes

* **cli,mcp:** validate issue URLs on skip add ([#182](https://github.com/costajohnt/oss-scout/issues/182)) ([7f7b3e8](https://github.com/costajohnt/oss-scout/commit/7f7b3e881de26c465ebf5ecd5cb2322e86d0b249)), closes [#134](https://github.com/costajohnt/oss-scout/issues/134)
* **mcp:** add shebang to server entry so the published bin runs under npx ([#173](https://github.com/costajohnt/oss-scout/issues/173)) ([f09d4d7](https://github.com/costajohnt/oss-scout/commit/f09d4d72090e3e4fa5ba2b1c32d41e9b72c3e665)), closes [#114](https://github.com/costajohnt/oss-scout/issues/114)
* **mcp:** make the package import side-effect-free ([#207](https://github.com/costajohnt/oss-scout/issues/207)) ([534cb31](https://github.com/costajohnt/oss-scout/commit/534cb310d225ab66ed31e56bee6a606e1af7ce71)), closes [#148](https://github.com/costajohnt/oss-scout/issues/148)
* **mcp:** persist server state and report persistence honestly ([#211](https://github.com/costajohnt/oss-scout/issues/211)) ([584e15a](https://github.com/costajohnt/oss-scout/commit/584e15a58cc852ec0f1e040cd9978aea50b5e488)), closes [#113](https://github.com/costajohnt/oss-scout/issues/113)
* **mcp:** report the real server version and manage versions via release-please ([#174](https://github.com/costajohnt/oss-scout/issues/174)) ([47e7c07](https://github.com/costajohnt/oss-scout/commit/47e7c0716ca595021f7ade1af0664b582726ba4d))
* **mcp:** stop the 60s tool timeout firing on every default search ([#206](https://github.com/costajohnt/oss-scout/issues/206)) ([63cdbc1](https://github.com/costajohnt/oss-scout/commit/63cdbc114b296741d7469ebeb3b7f6c7ed5b2e39)), closes [#143](https://github.com/costajohnt/oss-scout/issues/143)

## [0.8.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.7.0...mcp-server-v0.8.0) (2026-05-18)


### Features

* **search:** add diversityRatio counterweight to avoid echo-chamber bias ([#109](https://github.com/costajohnt/oss-scout/issues/109)) ([72376fe](https://github.com/costajohnt/oss-scout/commit/72376fe52003f0d21533ca9bad4d4ddd518f71ab))

## [0.7.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.6.0...mcp-server-v0.7.0) (2026-05-18)


### Features

* **search:** soft-boost ranking via preferLanguages and preferRepos ([#107](https://github.com/costajohnt/oss-scout/issues/107)) ([1e938a0](https://github.com/costajohnt/oss-scout/commit/1e938a08f51820a2a37df98f28964cb044957738))

## [0.6.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.5.0...mcp-server-v0.6.0) (2026-05-10)


### Features

* add scout features subcommand ([#92](https://github.com/costajohnt/oss-scout/issues/92)) ([#93](https://github.com/costajohnt/oss-scout/issues/93)) ([d873127](https://github.com/costajohnt/oss-scout/commit/d8731279414ab59bf5c8be56b59eb37767d9fa39))
* configurable anchor threshold + split ratio for scout features ([#98](https://github.com/costajohnt/oss-scout/issues/98) [#99](https://github.com/costajohnt/oss-scout/issues/99)) ([#101](https://github.com/costajohnt/oss-scout/issues/101)) ([051766a](https://github.com/costajohnt/oss-scout/commit/051766ac3ef2537b7c571fe5398ae946ddd333b5))

## [0.5.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.4.0...mcp-server-v0.5.0) (2026-04-18)

### Features

- include open-PR repos in Phase 0 search ([#65](https://github.com/costajohnt/oss-scout/issues/65)) ([#66](https://github.com/costajohnt/oss-scout/issues/66)) ([e5af4d2](https://github.com/costajohnt/oss-scout/commit/e5af4d2950bf243e6b77ba02344b4c2c4ad80045))

## [0.4.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.3.0...mcp-server-v0.4.0) (2026-04-01)

### Features

- add configurable inter-phase delay for rate limit management ([#59](https://github.com/costajohnt/oss-scout/issues/59)) ([7860bf9](https://github.com/costajohnt/oss-scout/commit/7860bf9115367a156cb16042503ebfca68f6f083))

### Bug Fixes

- MCP config parity, correct SKILL.md phase order, remove dead mocks ([#64](https://github.com/costajohnt/oss-scout/issues/64)) ([71fafb4](https://github.com/costajohnt/oss-scout/commit/71fafb4c96a6e7b8974495bb9e95e7dd1d695ea8))

## [0.3.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.2.1...mcp-server-v0.3.0) (2026-03-30)

### Features

- add skip list with 90-day auto-cull, search filtering, and CLI/MCP support ([#50](https://github.com/costajohnt/oss-scout/issues/50)) ([a60c0ef](https://github.com/costajohnt/oss-scout/commit/a60c0ef3cf9f9b8774e8a54f22173371cfa926c1))

### Bug Fixes

- address final audit findings — fake URLs, versions, SEO, edge cases ([6bb7be3](https://github.com/costajohnt/oss-scout/commit/6bb7be362952f4137d3cc50dee08858342fd3d92))
- final review cleanup — MCP name, timeout leak, dead code, error types ([9abcc6b](https://github.com/costajohnt/oss-scout/commit/9abcc6b20cb57bea823728896d49d324f6a1d4c8))
- skip list gist sync, MCP feedback, date validation ([1314aae](https://github.com/costajohnt/oss-scout/commit/1314aae1328093740be588a91164004ab30400e1))

## [0.2.1](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.2.0...mcp-server-v0.2.1) (2026-03-29)

### Bug Fixes

- address review findings — gist safety, MCP error handling, persistence ([5d1743c](https://github.com/costajohnt/oss-scout/commit/5d1743c962a0040a17aa108a7739cc267099dc7b))

## [0.2.0](https://github.com/costajohnt/oss-scout/compare/mcp-server-v0.1.0...mcp-server-v0.2.0) (2026-03-28)

### Features

- build MCP server with search, vet, and config tools ([#22](https://github.com/costajohnt/oss-scout/issues/22)) ([55d4ff8](https://github.com/costajohnt/oss-scout/commit/55d4ff8109d4e3d2828ae03a7349a20e59f9befd))
- initial extraction of oss-scout from oss-autopilot ([c9f52e9](https://github.com/costajohnt/oss-scout/commit/c9f52e92ecb337a68a4a5d7bea86b3101b434822))

### Bug Fixes

- correct plugin docs, add MCP validation, extract CLI error handler ([0a5ba37](https://github.com/costajohnt/oss-scout/commit/0a5ba379e7aad32d9b436403e311aa0f4524081d))
- improve error handling in state persistence and bootstrap ([#25](https://github.com/costajohnt/oss-scout/issues/25)) ([65a6064](https://github.com/costajohnt/oss-scout/commit/65a606494673f297abfb0431fd719b165f5b0cf5))
