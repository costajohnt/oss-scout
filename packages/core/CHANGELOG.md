# Changelog

## [1.16.0](https://github.com/costajohnt/oss-scout/compare/core-v1.15.0...core-v1.16.0) (2026-12-31)


### Features

* **config:** show a single preference ([#480](https://github.com/costajohnt/oss-scout/issues/480)) ([87658b1](https://github.com/costajohnt/oss-scout/commit/87658b19b09f0bb396cdd575208b99fb8d9f4a0e))


### Bug Fixes

* **config:** compare array entries case-insensitively ([#467](https://github.com/costajohnt/oss-scout/issues/467)) ([ace8154](https://github.com/costajohnt/oss-scout/commit/ace8154ef2768ce416edc15970ca37b1b225904c))
* **config:** reject repo entries that aren't owner/repo ([#478](https://github.com/costajohnt/oss-scout/issues/478)) ([4dafc70](https://github.com/costajohnt/oss-scout/commit/4dafc70728220fbf9ff95fb9d9f09b35c04025bb))
* **config:** show millisecond delays as exact seconds ([#464](https://github.com/costajohnt/oss-scout/issues/464)) ([404e6b7](https://github.com/costajohnt/oss-scout/commit/404e6b77ac62de3e7324c7a4416b065ce5fb6d1c))
* **config:** show millisecond delays as exact seconds ([#470](https://github.com/costajohnt/oss-scout/issues/470)) ([404e6b7](https://github.com/costajohnt/oss-scout/commit/404e6b77ac62de3e7324c7a4416b065ce5fb6d1c))
* **config:** throw ValidationError instead of raw Zod JSON for out-of-range numbers ([#463](https://github.com/costajohnt/oss-scout/issues/463)) ([7a3b504](https://github.com/costajohnt/oss-scout/commit/7a3b504baac14598fa8c3fbd0352b7b939a976db))
* **config:** throw ValidationError instead of raw Zod JSON for out-of-range numbers ([#471](https://github.com/costajohnt/oss-scout/issues/471)) ([7a3b504](https://github.com/costajohnt/oss-scout/commit/7a3b504baac14598fa8c3fbd0352b7b939a976db))
* **results:** say when a filter matched nothing ([#479](https://github.com/costajohnt/oss-scout/issues/479)) ([2f2d7ed](https://github.com/costajohnt/oss-scout/commit/2f2d7ed3fe86d92c0c7e7fc53d2ef039a8724838))
* **setup:** accept only whole numbers for minimum stars ([#465](https://github.com/costajohnt/oss-scout/issues/465)) ([8cc6526](https://github.com/costajohnt/oss-scout/commit/8cc65265d4823a060116610497b9312b34881b9d))
* **setup:** accept only whole numbers for minimum stars ([#468](https://github.com/costajohnt/oss-scout/issues/468)) ([8cc6526](https://github.com/costajohnt/oss-scout/commit/8cc65265d4823a060116610497b9312b34881b9d))

## [1.15.0](https://github.com/costajohnt/oss-scout/compare/core-v1.14.2...core-v1.15.0) (2026-12-22)


### Features

* **mcp:** mark which tools only read and which can remove data ([#453](https://github.com/costajohnt/oss-scout/issues/453)) ([c4d6d15](https://github.com/costajohnt/oss-scout/commit/c4d6d15718841fd5374b7df3afd0e6a84af0a3e2))
* **search:** add --starred-sweep to find new unlabeled issues across starred repos ([#396](https://github.com/costajohnt/oss-scout/issues/396)) ([bdc4b4e](https://github.com/costajohnt/oss-scout/commit/bdc4b4e1aaf0149f92959ee10ff7bb99058d2776))
* **search:** check maintainer activity and response time before searching a seeded repo ([#400](https://github.com/costajohnt/oss-scout/issues/400)) ([1a6dc1d](https://github.com/costajohnt/oss-scout/commit/1a6dc1d3355a435c3e325c45fc8546b372891a4c))
* **search:** resolve npm dependencies to GitHub repos for dependency seeds ([#398](https://github.com/costajohnt/oss-scout/issues/398)) ([8784b33](https://github.com/costajohnt/oss-scout/commit/8784b33de9e555618610974cd821384c042dc3f6))
* **search:** seed the maintained strategy with active repos in your languages ([#399](https://github.com/costajohnt/oss-scout/issues/399)) ([5f17dae](https://github.com/costajohnt/oss-scout/commit/5f17dae249abd6dde9ab8134f526176c2ae9e67c))
* **search:** seed the maintained strategy with repos from orgs you have merged PRs in ([#395](https://github.com/costajohnt/oss-scout/issues/395)) ([f475d9f](https://github.com/costajohnt/oss-scout/commit/f475d9f269b37a7ae449ec1bda6ecce0a8ebe6ee))
* **search:** seed the maintained strategy with your projects' dependencies ([#397](https://github.com/costajohnt/oss-scout/issues/397)) ([0956fff](https://github.com/costajohnt/oss-scout/commit/0956fff8a58d5fb7b10b294813ac5f58ca9116a4))


### Bug Fixes

* **action:** search every strategy and accept an unset search-token ([#411](https://github.com/costajohnt/oss-scout/issues/411)) ([875d6db](https://github.com/costajohnt/oss-scout/commit/875d6db87eb924d04baf99ad49db53d34d2a0468))
* **cli:** add the missing vet --json fields, honor config set --json, and clean skip list titles ([#439](https://github.com/costajohnt/oss-scout/issues/439)) ([685001a](https://github.com/costajohnt/oss-scout/commit/685001ab3319c6dffad438665d82c7ace74239dd))
* **cli:** stop commands from freezing when a GitHub quota is used up ([#436](https://github.com/costajohnt/oss-scout/issues/436)) ([685001a](https://github.com/costajohnt/oss-scout/commit/685001ab3319c6dffad438665d82c7ace74239dd))
* **config:** merge preferences per key, so turning on gist sync keeps the synced ones ([#405](https://github.com/costajohnt/oss-scout/issues/405)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **config:** parse numeric preferences strictly ([#442](https://github.com/costajohnt/oss-scout/issues/442)) ([13e4eb5](https://github.com/costajohnt/oss-scout/commit/13e4eb5887ebbb5febd192c0955332b12bb7bd60))
* **config:** reject inherited property names as config keys ([#453](https://github.com/costajohnt/oss-scout/issues/453)) ([c4d6d15](https://github.com/costajohnt/oss-scout/commit/c4d6d15718841fd5374b7df3afd0e6a84af0a3e2))
* **config:** show every preference in the config output ([#422](https://github.com/costajohnt/oss-scout/issues/422)) ([875d6db](https://github.com/costajohnt/oss-scout/commit/875d6db87eb924d04baf99ad49db53d34d2a0468))
* **deps:** clear the critical, high and production security advisories ([#449](https://github.com/costajohnt/oss-scout/issues/449)) ([a0e9ce6](https://github.com/costajohnt/oss-scout/commit/a0e9ce651f0c5d801eccea93410620c17b812cc7))
* **discovery:** give each phase its own budget in --full mode ([#390](https://github.com/costajohnt/oss-scout/issues/390)) ([e83a5cc](https://github.com/costajohnt/oss-scout/commit/e83a5cc9bb10f740e5c8220429edb9c8b54f130c))
* **features:** honor the skip list, and make results --new-only follow the last run ([#419](https://github.com/costajohnt/oss-scout/issues/419)) ([685001a](https://github.com/costajohnt/oss-scout/commit/685001ab3319c6dffad438665d82c7ace74239dd))
* **features:** read many anchor repos in seconds instead of two seconds each ([#452](https://github.com/costajohnt/oss-scout/issues/452)) ([685001a](https://github.com/costajohnt/oss-scout/commit/685001ab3319c6dffad438665d82c7ace74239dd))
* **features:** tell an outage from no results, hide rejected issues, and read busy repos ([#429](https://github.com/costajohnt/oss-scout/issues/429)) ([685001a](https://github.com/costajohnt/oss-scout/commit/685001ab3319c6dffad438665d82c7ace74239dd))
* **gist:** keep changes locally when a push fails ([#439](https://github.com/costajohnt/oss-scout/issues/439)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **gist:** rebuild a deleted state gist from the local cache ([#410](https://github.com/costajohnt/oss-scout/issues/410)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **mcp:** leave CONTRIBUTING.md text out of results and mark them as untrusted ([#412](https://github.com/costajohnt/oss-scout/issues/412)) ([685001a](https://github.com/costajohnt/oss-scout/commit/685001ab3319c6dffad438665d82c7ace74239dd))
* **plugin:** catch force pushes with git -C, + refspecs and grouped flags, and stop blocking safe commands ([#432](https://github.com/costajohnt/oss-scout/issues/432)) ([875d6db](https://github.com/costajohnt/oss-scout/commit/875d6db87eb924d04baf99ad49db53d34d2a0468))
* **plugin:** keep the session hook working without a writable HOME ([#453](https://github.com/costajohnt/oss-scout/issues/453)) ([c4d6d15](https://github.com/costajohnt/oss-scout/commit/c4d6d15718841fd5374b7df3afd0e6a84af0a3e2))
* **plugin:** let the format hook work from subfolders and with non-ASCII file names ([#453](https://github.com/costajohnt/oss-scout/issues/453)) ([c4d6d15](https://github.com/costajohnt/oss-scout/commit/c4d6d15718841fd5374b7df3afd0e6a84af0a3e2))
* **plugin:** never auto-approve a command that contains a git push ([#404](https://github.com/costajohnt/oss-scout/issues/404)) ([875d6db](https://github.com/costajohnt/oss-scout/commit/875d6db87eb924d04baf99ad49db53d34d2a0468))
* **plugin:** repair the agents' fallback gh commands ([#420](https://github.com/costajohnt/oss-scout/issues/420)) ([875d6db](https://github.com/costajohnt/oss-scout/commit/875d6db87eb924d04baf99ad49db53d34d2a0468))
* **search:** cover every configured language, including those with a space ([#418](https://github.com/costajohnt/oss-scout/issues/418)) ([d8c9d23](https://github.com/costajohnt/oss-scout/commit/d8c9d231ea25ec49501f73298a5c82d25a609f0a))
* **search:** find maintained repos by topic with repository search ([#435](https://github.com/costajohnt/oss-scout/issues/435)) ([d8c9d23](https://github.com/costajohnt/oss-scout/commit/d8c9d231ea25ec49501f73298a5c82d25a609f0a))
* **search:** give every maintained-repo source its turn ([#414](https://github.com/costajohnt/oss-scout/issues/414)) ([d8c9d23](https://github.com/costajohnt/oss-scout/commit/d8c9d231ea25ec49501f73298a5c82d25a609f0a))
* **search:** keep results found before a rate limit in the starred sweep ([#413](https://github.com/costajohnt/oss-scout/issues/413)) ([d8c9d23](https://github.com/costajohnt/oss-scout/commit/d8c9d231ea25ec49501f73298a5c82d25a609f0a))
* **search:** keep seed caches for their full 7 days ([#415](https://github.com/costajohnt/oss-scout/issues/415)) ([d8c9d23](https://github.com/costajohnt/oss-scout/commit/d8c9d231ea25ec49501f73298a5c82d25a609f0a))
* **search:** report a rate limit in the maintained strategy as one ([#439](https://github.com/costajohnt/oss-scout/issues/439)) ([d8c9d23](https://github.com/costajohnt/oss-scout/commit/d8c9d231ea25ec49501f73298a5c82d25a609f0a))
* **search:** report GraphQL rate limits as such, and drop repos that only rejected you ([#431](https://github.com/costajohnt/oss-scout/issues/431)) ([685001a](https://github.com/costajohnt/oss-scout/commit/685001ab3319c6dffad438665d82c7ace74239dd))
* **search:** stop dropping ordinary titles such as "When saving a file, ..." ([#427](https://github.com/costajohnt/oss-scout/issues/427)) ([d8c9d23](https://github.com/costajohnt/oss-scout/commit/d8c9d231ea25ec49501f73298a5c82d25a609f0a))
* **search:** stop skipped and starred issues from crowding out good results ([#437](https://github.com/costajohnt/oss-scout/issues/437)) ([d8c9d23](https://github.com/costajohnt/oss-scout/commit/d8c9d231ea25ec49501f73298a5c82d25a609f0a))
* **search:** use GitHub's asynchronous SBOM endpoint for dependency seeds ([#403](https://github.com/costajohnt/oss-scout/issues/403)) ([507d008](https://github.com/costajohnt/oss-scout/commit/507d008c0b5ee94ead1388b8fb6b6a4990ad7dce))
* **security:** keep the data folder private and refuse blocklist removals over MCP ([#434](https://github.com/costajohnt/oss-scout/issues/434)) ([875d6db](https://github.com/costajohnt/oss-scout/commit/875d6db87eb924d04baf99ad49db53d34d2a0468))
* **setup:** keep existing preferences when setup is run again ([#406](https://github.com/costajohnt/oss-scout/issues/406)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **skip:** keep manual skips when another machine clears results or skips again ([#445](https://github.com/costajohnt/oss-scout/issues/445)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **skip:** let skip add override an automatic skip, and keep results it unlocks ([#407](https://github.com/costajohnt/oss-scout/issues/407)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **state:** keep every change when several commands run at once ([#409](https://github.com/costajohnt/oss-scout/issues/409)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **state:** keep starred sweep progress and repo health updates when merging ([#408](https://github.com/costajohnt/oss-scout/issues/408)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **state:** never replace a state file that could not be read ([#438](https://github.com/costajohnt/oss-scout/issues/438)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **state:** reload settings in MCP, match skips in any case, count merged PRs once ([#440](https://github.com/costajohnt/oss-scout/issues/440)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **state:** stop leaving temporary files behind ([#453](https://github.com/costajohnt/oss-scout/issues/453)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **sync:** say when synced PR changes could not be saved ([#439](https://github.com/costajohnt/oss-scout/issues/439)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **vet-list:** stop a temporary GitHub error from changing saved results ([#450](https://github.com/costajohnt/oss-scout/issues/450)) ([37073f8](https://github.com/costajohnt/oss-scout/commit/37073f8d0ea7c2efcb3b16a6d5165903ac02d3b5))
* **vet:** count rebase-merged commits as recent activity, and correct two organisation names ([#431](https://github.com/costajohnt/oss-scout/issues/431)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** do not approve a repo when its AI policy could not be read ([#416](https://github.com/costajohnt/oss-scout/issues/416)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** find contribution guides the way GitHub does ([#447](https://github.com/costajohnt/oss-scout/issues/447)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** let a claim comment lapse after 90 days ([#448](https://github.com/costajohnt/oss-scout/issues/448)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** only let a PR that closes the issue mark it resolved ([#417](https://github.com/costajohnt/oss-scout/issues/417)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** recognise common claim comments, and ignore your own ([#426](https://github.com/costajohnt/oss-scout/issues/426)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** recognise merged PRs in the same organisation whatever the case ([#443](https://github.com/costajohnt/oss-scout/issues/443)) ([4a613b2](https://github.com/costajohnt/oss-scout/commit/4a613b26f1355a76707dc6714ad4c35be2575072))
* **vet:** reject a pull request given as an issue URL ([#439](https://github.com/costajohnt/oss-scout/issues/439)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** stop counting Node.js as clear requirements and "support" titles as undecided ([#430](https://github.com/costajohnt/oss-scout/issues/430)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** stop misreading CLA and test-tool words, and report failed SLM triage ([#440](https://github.com/costajohnt/oss-scout/issues/440)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** stop one long comment or issue body from blocking vetting ([#444](https://github.com/costajohnt/oss-scout/issues/444)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** stop reading bug reports and bot comments as claims ([#425](https://github.com/costajohnt/oss-scout/issues/425)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))
* **vet:** treat an issue assigned to someone else as claimed ([#424](https://github.com/costajohnt/oss-scout/issues/424)) ([17784ab](https://github.com/costajohnt/oss-scout/commit/17784abd084759a6d86b5057bd090047b98f8f32))

## [1.14.2](https://github.com/costajohnt/oss-scout/compare/core-v1.14.1...core-v1.14.2) (2026-11-13)


### Bug Fixes

* **features:** apply minStars to feature discovery ([#387](https://github.com/costajohnt/oss-scout/issues/387)) ([36474d3](https://github.com/costajohnt/oss-scout/commit/36474d385e53ac965b4932c416f3c3df43b9ba0b))

## [1.14.1](https://github.com/costajohnt/oss-scout/compare/core-v1.14.0...core-v1.14.1) (2026-11-13)


### Bug Fixes

* **search:** apply minStars to the warm-repo phase ([#385](https://github.com/costajohnt/oss-scout/issues/385)) ([2820819](https://github.com/costajohnt/oss-scout/commit/282081929674116e290ecea7454f160be3c3ae6b))

## [1.14.0](https://github.com/costajohnt/oss-scout/compare/core-v1.13.0...core-v1.14.0) (2026-11-12)


### Features

* **vet:** add complexIssues setting to unlock larger issues in contributed repos ([#383](https://github.com/costajohnt/oss-scout/issues/383)) ([0d22f4d](https://github.com/costajohnt/oss-scout/commit/0d22f4d4257930ab2ca60ea05df620ec435f98db))

## [1.13.0](https://github.com/costajohnt/oss-scout/compare/core-v1.12.1...core-v1.13.0) (2026-11-11)


### Features

* **search:** watch every warm repo and rank issues before vetting ([#381](https://github.com/costajohnt/oss-scout/issues/381)) ([0f3ff47](https://github.com/costajohnt/oss-scout/commit/0f3ff4747692a2169e80a5167b70b03db6e13fa6))

## [1.12.1](https://github.com/costajohnt/oss-scout/compare/core-v1.12.0...core-v1.12.1) (2026-11-11)


### Bug Fixes

* **core:** audit 2026-10-30 findings (issue-title question filter, search budget wait, action version pin, atomic cache writes, control characters in titles) ([0be9dc6](https://github.com/costajohnt/oss-scout/commit/0be9dc63dc3baa9a7758e86d30642483f5b92dde))

## [1.12.0](https://github.com/costajohnt/oss-scout/compare/core-v1.11.0...core-v1.12.0) (2026-10-28)


### Features

* catch "we" offers, investigate-and-fix claims, and AGENTS.md bans ([#373](https://github.com/costajohnt/oss-scout/issues/373)) ([d997ce9](https://github.com/costajohnt/oss-scout/commit/d997ce937d145ab22aeb81f79e240f1ade5fde3c))

## [1.11.0](https://github.com/costajohnt/oss-scout/compare/core-v1.10.2...core-v1.11.0) (2026-10-28)


### Features

* flag untakeable issues during vetting (reporter offers, bot filers, AI policies) ([#371](https://github.com/costajohnt/oss-scout/issues/371)) ([b1c5057](https://github.com/costajohnt/oss-scout/commit/b1c505792b967dc7ba3275bfb25e0ca4434a78e4))

## [1.10.2](https://github.com/costajohnt/oss-scout/compare/core-v1.10.1...core-v1.10.2) (2026-10-28)


### Bug Fixes

* drop sub-minStars repos before vetting in GraphQL search phases ([#369](https://github.com/costajohnt/oss-scout/issues/369)) ([342db3d](https://github.com/costajohnt/oss-scout/commit/342db3d3d9910a66e9c41ae881aaa15b0e8c7ecd))

## [1.10.1](https://github.com/costajohnt/oss-scout/compare/core-v1.10.0...core-v1.10.1) (2026-10-28)


### Bug Fixes

* cut rate-limit pressure: cache missing-file probes, merge stats via GraphQL ([#367](https://github.com/costajohnt/oss-scout/issues/367)) ([269e68f](https://github.com/costajohnt/oss-scout/commit/269e68f432fb2e8d10fb76dbe7e9876c432b21a4))

## [1.10.0](https://github.com/costajohnt/oss-scout/compare/core-v1.9.0...core-v1.10.0) (2026-10-28)


### Features

* log per-run GitHub API usage to ~/.oss-scout/runs.jsonl ([#364](https://github.com/costajohnt/oss-scout/issues/364)) ([de9d15b](https://github.com/costajohnt/oss-scout/commit/de9d15b007cf708a79e6c53e88f53a1be3487f4f))


### Bug Fixes

* **deps:** bump zod to 4.6.7 and body-parser to 2.4.0 for high advisories ([#365](https://github.com/costajohnt/oss-scout/issues/365)) ([1cb8a99](https://github.com/costajohnt/oss-scout/commit/1cb8a9958c1672ac67c6d4140d90bc66c83e846a))

## [1.9.0](https://github.com/costajohnt/oss-scout/compare/core-v1.8.2...core-v1.9.0) (2026-10-17)


### Features

* **search:** add a full search that runs every strategy in one run ([#362](https://github.com/costajohnt/oss-scout/issues/362)) ([171a766](https://github.com/costajohnt/oss-scout/commit/171a766fec908c246b975fef0b27876faa86b075))

## [1.8.2](https://github.com/costajohnt/oss-scout/compare/core-v1.8.1...core-v1.8.2) (2026-10-10)


### Bug Fixes

* **deps:** patch transitive security advisories ([#360](https://github.com/costajohnt/oss-scout/issues/360)) ([96804bf](https://github.com/costajohnt/oss-scout/commit/96804bf0b171f5f42cd0cf63551c27627a2db294))
* tombstone culled transient skips so gist merges cannot restore them ([#358](https://github.com/costajohnt/oss-scout/issues/358)) ([0059415](https://github.com/costajohnt/oss-scout/commit/00594154204278e80accd103124033334bba1ea1))

## [1.8.1](https://github.com/costajohnt/oss-scout/compare/core-v1.8.0...core-v1.8.1) (2026-10-10)


### Bug Fixes

* **core:** migrate the inherited 30s inter-phase delay to 0 on load ([#351](https://github.com/costajohnt/oss-scout/issues/351)) ([cf1113c](https://github.com/costajohnt/oss-scout/commit/cf1113c47734a3905022168261cddb7a04edaefe)), closes [#349](https://github.com/costajohnt/oss-scout/issues/349)
* **deps:** bump @modelcontextprotocol/sdk to 1.32.1 and express to 5.3.0 to clear the high and critical production audit advisories ([a91d0f7](https://github.com/costajohnt/oss-scout/commit/a91d0f7cd42f4630b6af7dc737fb0e0fdb2f56a0))
* **formatter:** link digest issues via redirect.github.com to avoid backlinks ([#357](https://github.com/costajohnt/oss-scout/issues/357)) ([4bbf161](https://github.com/costajohnt/oss-scout/commit/4bbf161c9e75e32f52670954e76abdfce72296ad)), closes [#356](https://github.com/costajohnt/oss-scout/issues/356)
* **search:** comma syntax for multi-label, drop stars from phase-3 query ([#347](https://github.com/costajohnt/oss-scout/issues/347)) ([409933b](https://github.com/costajohnt/oss-scout/commit/409933b75acfb3afb085ce20e7a13bf29e434ae6))
* **skip:** TTL vetter-derived transient skips instead of making them permanent ([#353](https://github.com/costajohnt/oss-scout/issues/353)) ([9b63c4b](https://github.com/costajohnt/oss-scout/commit/9b63c4b4f95129fa8a660ea29e9471d1dec9e27a))

## [1.8.0](https://github.com/costajohnt/oss-scout/compare/core-v1.7.1...core-v1.8.0) (2026-09-19)


### Features

* make the skip list permanent and route vetter-rejected issues into it ([#345](https://github.com/costajohnt/oss-scout/issues/345)) ([9af51ab](https://github.com/costajohnt/oss-scout/commit/9af51ab9cea06a99d522cdc9441a69840b6f9d36)), closes [#343](https://github.com/costajohnt/oss-scout/issues/343)


### Bug Fixes

* drop the default 30s inter-phase and 90s broad-phase sleeps ([#344](https://github.com/costajohnt/oss-scout/issues/344)) ([a21b4c0](https://github.com/costajohnt/oss-scout/commit/a21b4c07ae6206a77aeca3a2c5a795b07539cf7a)), closes [#334](https://github.com/costajohnt/oss-scout/issues/334)

## [1.7.1](https://github.com/costajohnt/oss-scout/compare/core-v1.7.0...core-v1.7.1) (2026-09-19)


### Bug Fixes

* drop non-actionable issues and stop passing every body as clear ([#341](https://github.com/costajohnt/oss-scout/issues/341)) ([d346dfd](https://github.com/costajohnt/oss-scout/commit/d346dfd494ceaf4fecef1f74e1931a0452c56148))
* resolve CLI version through the node_modules/.bin symlink ([#340](https://github.com/costajohnt/oss-scout/issues/340)) ([23428d2](https://github.com/costajohnt/oss-scout/commit/23428d210377c754abcebf324d8d131f43f2d429)), closes [#338](https://github.com/costajohnt/oss-scout/issues/338)

## [1.7.0](https://github.com/costajohnt/oss-scout/compare/core-v1.6.0...core-v1.7.0) (2026-09-19)


### Features

* **core:** round-robin search strategies, one strategy per run ([#337](https://github.com/costajohnt/oss-scout/issues/337)) ([b2cb80b](https://github.com/costajohnt/oss-scout/commit/b2cb80bbafed81a83205b288f2be78bc624a073a))


### Bug Fixes

* **core:** cap vetted candidates per repo in known-repo phases so every merged-PR and starred repo is searched ([#325](https://github.com/costajohnt/oss-scout/issues/325)) ([34371f0](https://github.com/costajohnt/oss-scout/commit/34371f06c757c75229f6b221fd45a2d3fa8b1bc6))
* **core:** rotate the repo window of capped phases so every contributed and starred repo gets searched ([#335](https://github.com/costajohnt/oss-scout/issues/335)) ([7a010e6](https://github.com/costajohnt/oss-scout/commit/7a010e6b748a1ca402725b6a035d3dd6f9b287e2))
* **core:** use comma-joined label qualifier in the features broad search ([#329](https://github.com/costajohnt/oss-scout/issues/329)) ([b032a07](https://github.com/costajohnt/oss-scout/commit/b032a077ba14828470e21c4dd18aa219fd933178))
* **core:** use comma-joined label qualifier so multi-label search is a real OR ([#327](https://github.com/costajohnt/oss-scout/issues/327)) ([73ca31c](https://github.com/costajohnt/oss-scout/commit/73ca31cf06677afa5e4ce20a3037b7f7c5a32e9c))

## [1.6.0](https://github.com/costajohnt/oss-scout/compare/core-v1.5.2...core-v1.6.0) (2026-08-11)


### Features

* add orgs search phase targeting preferredOrgs ([#322](https://github.com/costajohnt/oss-scout/issues/322)) ([ea594c1](https://github.com/costajohnt/oss-scout/commit/ea594c12bb4d81b701bac9ff424bee5dc87057c4))

## [1.5.2](https://github.com/costajohnt/oss-scout/compare/core-v1.5.1...core-v1.5.2) (2026-08-07)


### Bug Fixes

* address all 15 findings from the round-2 audit ([3ecfcf0](https://github.com/costajohnt/oss-scout/commit/3ecfcf0b74b073568c83d0f685a42809be8e6527))
* address all 15 findings from the round-2 audit ([#318](https://github.com/costajohnt/oss-scout/issues/318)) ([3ecfcf0](https://github.com/costajohnt/oss-scout/commit/3ecfcf0b74b073568c83d0f685a42809be8e6527))
* **bootstrap:** report saved counts, not partial or pre-existing ones ([a9300a3](https://github.com/costajohnt/oss-scout/commit/a9300a3a07ada9faee8a6c1a491036832bb242f1)), closes [#313](https://github.com/costajohnt/oss-scout/issues/313)
* **commands:** degrade gist mode to local when no token is available ([c32cce9](https://github.com/costajohnt/oss-scout/commit/c32cce9afb6c640cfe6fd0d08f560f59c7881957)), closes [#304](https://github.com/costajohnt/oss-scout/issues/304)
* **discovery:** say quota-unknown when the preflight failed, not a fabricated number ([41bd010](https://github.com/costajohnt/oss-scout/commit/41bd010c59b9cd12fccc1980f93e451349416c47)), closes [#309](https://github.com/costajohnt/oss-scout/issues/309)
* **features:** clamp splitRatio so results can't exceed count ([4044f50](https://github.com/costajohnt/oss-scout/commit/4044f5040c4dfaf1cab91871faf76ae99bd21dcb)), closes [#312](https://github.com/costajohnt/oss-scout/issues/312)
* **features:** honor excludeRepos, excludeOrgs, and aiPolicyBlocklist ([dc8b9e8](https://github.com/costajohnt/oss-scout/commit/dc8b9e8bbd4762ae71d6e5f8a00608d72830da0d)), closes [#307](https://github.com/costajohnt/oss-scout/issues/307)
* **markdown:** neutralize markdown injection from untrusted issue titles ([8ddf21a](https://github.com/costajohnt/oss-scout/commit/8ddf21ad241120e609ba9047b2ec7e596420249b)), closes [#308](https://github.com/costajohnt/oss-scout/issues/308)
* **roadmap:** skip code fences and inline code when scanning #N refs ([25f4b42](https://github.com/costajohnt/oss-scout/commit/25f4b426bc2d6b925797c4690fd4b3ad4f3cb4e2)), closes [#315](https://github.com/costajohnt/oss-scout/issues/315)
* **setup:** surface dropped tokens, floor minStars, warn on empty username ([98e4708](https://github.com/costajohnt/oss-scout/commit/98e4708013c300fd42d2d3677a04c0e784e406eb)), closes [#314](https://github.com/costajohnt/oss-scout/issues/314)
* **slm-triage:** refuse redirects on the triage POST ([b169d0b](https://github.com/costajohnt/oss-scout/commit/b169d0b29863e5687538c561fad838500e998b4e)), closes [#310](https://github.com/costajohnt/oss-scout/issues/310)
* **state:** never resurrect a resolved PR into openPRs during merge ([c332650](https://github.com/costajohnt/oss-scout/commit/c332650fcd9e99281965e92c39424016a8f421c1)), closes [#303](https://github.com/costajohnt/oss-scout/issues/303)
* **vetting:** treat bare 403s as repo-scoped instead of aborting the batch ([4cac0ba](https://github.com/costajohnt/oss-scout/commit/4cac0bae8dd09c5e77abde109ec11933f2506ce0)), closes [#305](https://github.com/costajohnt/oss-scout/issues/305)

## [1.5.1](https://github.com/costajohnt/oss-scout/compare/core-v1.5.0...core-v1.5.1) (2026-08-07)


### Bug Fixes

* address all 27 findings from the 2026-08-07 repository audit ([9fd4e70](https://github.com/costajohnt/oss-scout/commit/9fd4e705de9f38c9ae4a3d73c33d48b1baa2ff27))
* address all 27 findings from the 2026-08-07 repository audit ([#301](https://github.com/costajohnt/oss-scout/issues/301)) ([9fd4e70](https://github.com/costajohnt/oss-scout/commit/9fd4e705de9f38c9ae4a3d73c33d48b1baa2ff27))
* **cli:** reject numeric arguments with trailing garbage ([13fc68a](https://github.com/costajohnt/oss-scout/commit/13fc68a431c143373efb8c8b5a493a98b904f097)), closes [#291](https://github.com/costajohnt/oss-scout/issues/291)
* **cli:** reject numeric arguments with trailing garbage ([a8aa743](https://github.com/costajohnt/oss-scout/commit/a8aa743eb531786f7447a9eb9cc0b8b4a9235b84)), closes [#291](https://github.com/costajohnt/oss-scout/issues/291)
* **config:** restrict slmTriageHost to local/private addresses ([dc16e5b](https://github.com/costajohnt/oss-scout/commit/dc16e5bc99f7875c96291d7b69b092fe3914acb5)), closes [#300](https://github.com/costajohnt/oss-scout/issues/300)
* **discovery:** don't abort the whole search on exhausted Search-API quota ([5476b35](https://github.com/costajohnt/oss-scout/commit/5476b3551334941f74b8fdd5d2f9c2b621c55732)), closes [#284](https://github.com/costajohnt/oss-scout/issues/284)
* **discovery:** don't let an unparseable updated_at bypass the age filter ([ad45e83](https://github.com/costajohnt/oss-scout/commit/ad45e83039d2b070788cdad48586d08b1e1ad9a2)), closes [#289](https://github.com/costajohnt/oss-scout/issues/289)
* **discovery:** make the preflight-failure fallback actually conservative ([d58f035](https://github.com/costajohnt/oss-scout/commit/d58f035ef6d86ee75c59cc5f71812edc99b6dc53)), closes [#288](https://github.com/costajohnt/oss-scout/issues/288)
* **eligibility:** fetch past a full last comment page in checkNotClaimed ([83a238b](https://github.com/costajohnt/oss-scout/commit/83a238b26803ec2d701c14bdf24e81611cb1d432)), closes [#293](https://github.com/costajohnt/oss-scout/issues/293)
* **gist:** don't overwrite a remote gist whose content fails validation ([fcd55a8](https://github.com/costajohnt/oss-scout/commit/fcd55a887a8097d79f6f70b767e9a42f2e9d7564)), closes [#286](https://github.com/costajohnt/oss-scout/issues/286)
* **gist:** drop tombstones with an unparseable removedAt during GC ([eaa8fe1](https://github.com/costajohnt/oss-scout/commit/eaa8fe19aaa7766d757070a152b3a55257c73fb5)), closes [#292](https://github.com/costajohnt/oss-scout/issues/292)
* **packaging:** put types first in conditional exports; drop dangling sourcemap ([f84d911](https://github.com/costajohnt/oss-scout/commit/f84d9117f47471ae3513de211480c2b738965474)), closes [#280](https://github.com/costajohnt/oss-scout/issues/280)
* **repo-health:** schema-version the health cache key ([6747b85](https://github.com/costajohnt/oss-scout/commit/6747b85e2261078a21675e3255986a4857ca929d)), closes [#285](https://github.com/costajohnt/oss-scout/issues/285)
* **results:** record tombstones when clearing saved results ([0bf0781](https://github.com/costajohnt/oss-scout/commit/0bf07812bb1364b4489dd36e7e435a4ce7d9e53f)), closes [#276](https://github.com/costajohnt/oss-scout/issues/276)
* **scout:** merge on-disk changes into local-mode checkpoint ([0cd54cd](https://github.com/costajohnt/oss-scout/commit/0cd54cdc681fd8203223f5f03211666502e3cb2d)), closes [#294](https://github.com/costajohnt/oss-scout/issues/294)
* **search-budget:** reserve the granted slot in waitForBudget ([2df2675](https://github.com/costajohnt/oss-scout/commit/2df26751b72bbfc29e5bb62163bd6fde835f5120)), closes [#287](https://github.com/costajohnt/oss-scout/issues/287)
* **sync:** persist state after sync in the CLI's local persistence mode ([0b208e0](https://github.com/costajohnt/oss-scout/commit/0b208e0380e9982570278ba6abbb57fde1823346)), closes [#275](https://github.com/costajohnt/oss-scout/issues/275)
* **vetting:** abort the batch on non-rate-limit 403s, not just 401 ([a2261e4](https://github.com/costajohnt/oss-scout/commit/a2261e4e8e3bb987d3ab81ef34c24935d18025bb)), closes [#290](https://github.com/costajohnt/oss-scout/issues/290)

## [1.5.0](https://github.com/costajohnt/oss-scout/compare/core-v1.4.1...core-v1.5.0) (2026-07-21)


### Features

* **vetting:** gate approve on repo-intrinsic merge acceptance ([#270](https://github.com/costajohnt/oss-scout/issues/270)) ([4f56e83](https://github.com/costajohnt/oss-scout/commit/4f56e8313a5a50cd3868fbb3b3fa99ab51aa40f3))

## [1.4.1](https://github.com/costajohnt/oss-scout/compare/core-v1.4.0...core-v1.4.1) (2026-07-15)


### Bug Fixes

* **discovery:** gate broad/maintained phases on viable candidates and log gate skips ([#267](https://github.com/costajohnt/oss-scout/issues/267)) ([16ac299](https://github.com/costajohnt/oss-scout/commit/16ac299267cd870d0af5ec89077dc8a429726e4a))

## [1.4.0](https://github.com/costajohnt/oss-scout/compare/core-v1.3.0...core-v1.4.0) (2026-07-07)


### Features

* **core:** move broad issue search to GraphQL and rotate language slices across runs ([#262](https://github.com/costajohnt/oss-scout/issues/262)) ([6edac7a](https://github.com/costajohnt/oss-scout/commit/6edac7a63b7428050dd30c2d0301e2a95f7be629))

## [1.3.0](https://github.com/costajohnt/oss-scout/compare/core-v1.2.4...core-v1.3.0) (2026-07-06)


### Features

* **vetting:** batch merged-PR repo checks via GraphQL search to free the Search API budget ([#259](https://github.com/costajohnt/oss-scout/issues/259)) ([c1243c8](https://github.com/costajohnt/oss-scout/commit/c1243c8fdcfff4cad8199e79b76ef97661647f38))


### Bug Fixes

* **bootstrap:** pace bootstrap searches through the search budget tracker ([#256](https://github.com/costajohnt/oss-scout/issues/256)) ([f203354](https://github.com/costajohnt/oss-scout/commit/f2033547ef394fbee084f9f72a94e742d1daf574))
* **github:** retry transient 5xx/network errors via @octokit/plugin-retry ([#257](https://github.com/costajohnt/oss-scout/issues/257)) ([aab4a94](https://github.com/costajohnt/oss-scout/commit/aab4a94a7565db6ab4ed86cafc924cbd6f04a2f9))


### Performance Improvements

* **vetting:** ETag-cache doc probes and health commits so revalidation is rate-limit-free ([#258](https://github.com/costajohnt/oss-scout/issues/258)) ([7870d79](https://github.com/costajohnt/oss-scout/commit/7870d7930b57ccfda330c97c0f3b55dbc911c3ad))

## [1.2.4](https://github.com/costajohnt/oss-scout/compare/core-v1.2.3...core-v1.2.4) (2026-06-30)


### Bug Fixes

* **discovery:** count only new-repo candidates toward the broad-phase skip ([#254](https://github.com/costajohnt/oss-scout/issues/254)) ([cb7396e](https://github.com/costajohnt/oss-scout/commit/cb7396ef4d4bb5e00ed121fc792c612617fc0842))

## [1.2.3](https://github.com/costajohnt/oss-scout/compare/core-v1.2.2...core-v1.2.3) (2026-06-29)


### Bug Fixes

* **vetting:** skip issues whose linked PR is already merged or closed ([#249](https://github.com/costajohnt/oss-scout/issues/249)) ([#252](https://github.com/costajohnt/oss-scout/issues/252)) ([0472a97](https://github.com/costajohnt/oss-scout/commit/0472a9761b095972a6d72cc43a8acc6d7d329150))

## [1.2.2](https://github.com/costajohnt/oss-scout/compare/core-v1.2.1...core-v1.2.2) (2026-06-28)


### Bug Fixes

* **search:** exclude recently-surfaced results so consecutive searches rotate ([#249](https://github.com/costajohnt/oss-scout/issues/249)) ([#250](https://github.com/costajohnt/oss-scout/issues/250)) ([57d673f](https://github.com/costajohnt/oss-scout/commit/57d673f044f739604c55e6947531badb2622b291))

## [1.2.1](https://github.com/costajohnt/oss-scout/compare/core-v1.2.0...core-v1.2.1) (2026-06-20)


### Bug Fixes

* cap Phase 0's budget share so starred/broad phases run again ([#246](https://github.com/costajohnt/oss-scout/issues/246)) ([5fba032](https://github.com/costajohnt/oss-scout/commit/5fba032d68e7ad43ef0aaba8bf0c9e928945fcb5))

## [1.2.0](https://github.com/costajohnt/oss-scout/compare/core-v1.1.0...core-v1.2.0) (2026-06-19)


### Features

* broaden contributed-repo discovery depth and age window ([#244](https://github.com/costajohnt/oss-scout/issues/244)) ([1ef851a](https://github.com/costajohnt/oss-scout/commit/1ef851a99a8e1c64eb1f7155ccd1c1354be5436b))

## [1.1.0](https://github.com/costajohnt/oss-scout/compare/core-v1.0.0...core-v1.1.0) (2026-06-12)


### Features

* **personalization:** implement avoidRepos and boostIssueTypes ([#168](https://github.com/costajohnt/oss-scout/issues/168)) ([#239](https://github.com/costajohnt/oss-scout/issues/239)) ([1f24ea8](https://github.com/costajohnt/oss-scout/commit/1f24ea8cb739025099ce992ebd5ecc8a12634678))

## [1.0.0](https://github.com/costajohnt/oss-scout/compare/core-v0.11.0...core-v1.0.0) (2026-06-11)


### ⚠ BREAKING CHANGES

* **types:** tighten exported types for the next major ([#158](https://github.com/costajohnt/oss-scout/issues/158)) (#233)

### Features

* **cli:** surface boost reasons and diversity slot in non-JSON output ([#111](https://github.com/costajohnt/oss-scout/issues/111)) ([6135693](https://github.com/costajohnt/oss-scout/commit/61356934dd5a0de7ba2e60bed054de64981d2991))
* **config:** persist personalization preferences ([#168](https://github.com/costajohnt/oss-scout/issues/168)) ([#229](https://github.com/costajohnt/oss-scout/issues/229)) ([0d6488c](https://github.com/costajohnt/oss-scout/commit/0d6488c4325c0600f14df8a9e067d62906437465))
* **core:** logger level control + ScoutStateWriter injectable + export bootstrapScout ([#218](https://github.com/costajohnt/oss-scout/issues/218)) ([fb16f83](https://github.com/costajohnt/oss-scout/commit/fb16f834469218305d2ac6bba1af3afda0906ea7))
* **results:** add --new-only / --since filtering and --markdown export ([#170](https://github.com/costajohnt/oss-scout/issues/170)) ([#225](https://github.com/costajohnt/oss-scout/issues/225)) ([1f43514](https://github.com/costajohnt/oss-scout/commit/1f435145a4704099721c3070aa261d3c665f3665))
* **scoring:** populate the hasActiveMaintainers repo signal ([#167](https://github.com/costajohnt/oss-scout/issues/167)) ([#230](https://github.com/costajohnt/oss-scout/issues/230)) ([e38b319](https://github.com/costajohnt/oss-scout/commit/e38b319403061c82e5f2159acccaca621ff8b0e8))
* sync command to reconcile tracked open PRs ([#164](https://github.com/costajohnt/oss-scout/issues/164)) ([#231](https://github.com/costajohnt/oss-scout/issues/231)) ([e56990b](https://github.com/costajohnt/oss-scout/commit/e56990b87b8b093401bfa8728d8e41253c550823))
* **vet-list:** claim-watch status deltas ([#165](https://github.com/costajohnt/oss-scout/issues/165)) ([#228](https://github.com/costajohnt/oss-scout/issues/228)) ([4e38ce0](https://github.com/costajohnt/oss-scout/commit/4e38ce0156ead6f52f1de49ab025dd4d136fcc8a))
* **vetting:** classify the user's own in-flight PR vs competition ([#166](https://github.com/costajohnt/oss-scout/issues/166)) ([#227](https://github.com/costajohnt/oss-scout/issues/227)) ([1584819](https://github.com/costajohnt/oss-scout/commit/15848191ccb31bc055b5ad836d026f245ee27975))


### Bug Fixes

* **cli,mcp:** validate issue URLs on skip add ([#182](https://github.com/costajohnt/oss-scout/issues/182)) ([7f7b3e8](https://github.com/costajohnt/oss-scout/commit/7f7b3e881de26c465ebf5ecd5cb2322e86d0b249)), closes [#134](https://github.com/costajohnt/oss-scout/issues/134)
* **cli:** document the -- escape for dash-prefixed config values ([#200](https://github.com/costajohnt/oss-scout/issues/200)) ([55728e6](https://github.com/costajohnt/oss-scout/commit/55728e6dd622f16f216cc641ae3082724f0b1fcb)), closes [#132](https://github.com/costajohnt/oss-scout/issues/132)
* **cli:** honor the gist persistence preference in commands ([#213](https://github.com/costajohnt/oss-scout/issues/213)) ([fd3b22b](https://github.com/costajohnt/oss-scout/commit/fd3b22b3045ca22e9838794fc4b78ed74070d9ce)), closes [#115](https://github.com/costajohnt/oss-scout/issues/115)
* **cli:** honor the JSON contract for hints, validation, and setup ([#199](https://github.com/costajohnt/oss-scout/issues/199)) ([8a8ec5e](https://github.com/costajohnt/oss-scout/commit/8a8ec5eddaf68220b550ab91b2fa9fdfc3f56582)), closes [#131](https://github.com/costajohnt/oss-scout/issues/131)
* **cli:** let the defaultStrategy preference take effect ([#181](https://github.com/costajohnt/oss-scout/issues/181)) ([34e0c69](https://github.com/costajohnt/oss-scout/commit/34e0c6903ec3e4ffdf68cc5d98c99e35bb5e37be)), closes [#133](https://github.com/costajohnt/oss-scout/issues/133)
* **core:** bound the CONTRIBUTING-parse regexes against attacker-controlled input ([#205](https://github.com/costajohnt/oss-scout/issues/205)) ([766b5dc](https://github.com/costajohnt/oss-scout/commit/766b5dcabb09c11a71fe159547e12c028d5e3900)), closes [#152](https://github.com/costajohnt/oss-scout/issues/152)
* **core:** classify abuse-detection 403s as rate-limit errors everywhere ([#191](https://github.com/costajohnt/oss-scout/issues/191)) ([4d45f2d](https://github.com/costajohnt/oss-scout/commit/4d45f2d7ab88add30e7d2d0a62fd315ea34434f0)), closes [#138](https://github.com/costajohnt/oss-scout/issues/138)
* **core:** clause-based claim detection instead of substring matching ([#183](https://github.com/costajohnt/oss-scout/issues/183)) ([aabe029](https://github.com/costajohnt/oss-scout/commit/aabe029696b63fc39415f01a3dffb03931a11b27)), closes [#126](https://github.com/costajohnt/oss-scout/issues/126)
* **core:** dedup input URLs in parallel vetting ([#190](https://github.com/costajohnt/oss-scout/issues/190)) ([69334d2](https://github.com/costajohnt/oss-scout/commit/69334d259c03a889fa8436cb272adc025df55f5d)), closes [#129](https://github.com/costajohnt/oss-scout/issues/129)
* **core:** default createScout to local persistence instead of throwaway state ([#210](https://github.com/costajohnt/oss-scout/issues/210)) ([2b23b12](https://github.com/costajohnt/oss-scout/commit/2b23b12383a31ee1810ce4ea077ad3f2d92c32c6)), closes [#116](https://github.com/costajohnt/oss-scout/issues/116)
* **core:** detect closed issues during vetting ([#196](https://github.com/costajohnt/oss-scout/issues/196)) ([d3954d2](https://github.com/costajohnt/oss-scout/commit/d3954d28e1168a980d4f4c87a72e91975db84255)), closes [#120](https://github.com/costajohnt/oss-scout/issues/120)
* **core:** detect truncated gist scans and warn before creating a possible duplicate ([#186](https://github.com/costajohnt/oss-scout/issues/186)) ([539ee4c](https://github.com/costajohnt/oss-scout/commit/539ee4c5195cafab541a6ce10c689edb139bb9a7)), closes [#141](https://github.com/costajohnt/oss-scout/issues/141)
* **core:** evict stale http-cache entries on every cache-burning entry point ([#178](https://github.com/costajohnt/oss-scout/issues/178)) ([622189f](https://github.com/costajohnt/oss-scout/commit/622189f6becc0199d68c3527633e5a9d93208fcc))
* **core:** fetch only the newest comment pages in claim detection ([#187](https://github.com/costajohnt/oss-scout/issues/187)) ([d63736d](https://github.com/costajohnt/oss-scout/commit/d63736d3c0b8c2409aef67855358be5d1cd3eda3)), closes [#127](https://github.com/costajohnt/oss-scout/issues/127)
* **core:** in-flight dedup for per-repo lookups during parallel vetting ([#198](https://github.com/costajohnt/oss-scout/issues/198)) ([2739a32](https://github.com/costajohnt/oss-scout/commit/2739a32acc61c44ecc544103ae6f63cb375c5b04)), closes [#124](https://github.com/costajohnt/oss-scout/issues/124)
* **core:** make the broad-phase skip threshold satisfiable ([#180](https://github.com/costajohnt/oss-scout/issues/180)) ([4d09550](https://github.com/costajohnt/oss-scout/commit/4d0955013d9df070f4e2f1b2276b0ac079ace874)), closes [#123](https://github.com/costajohnt/oss-scout/issues/123)
* **core:** never cache vetting results built on inconclusive checks ([#188](https://github.com/costajohnt/oss-scout/issues/188)) ([f26e76d](https://github.com/costajohnt/oss-scout/commit/f26e76d7ee8f1990d53ba5c2532944e0f454f850)), closes [#122](https://github.com/costajohnt/oss-scout/issues/122)
* **core:** parse GitHub URLs with the URL class instead of unanchored regexes ([#185](https://github.com/costajohnt/oss-scout/issues/185)) ([bc4fa75](https://github.com/costajohnt/oss-scout/commit/bc4fa750c51583c1a41951506cf624f9430fc549)), closes [#135](https://github.com/costajohnt/oss-scout/issues/135)
* **core:** per-label queries restore any-of semantics in starred search ([#194](https://github.com/costajohnt/oss-scout/issues/194)) ([2f2255c](https://github.com/costajohnt/oss-scout/commit/2f2255ce557fecb175235049cd28462380c11b46)), closes [#118](https://github.com/costajohnt/oss-scout/issues/118)
* **core:** per-language broad feature queries via the cached search path ([#197](https://github.com/costajohnt/oss-scout/issues/197)) ([f6be7af](https://github.com/costajohnt/oss-scout/commit/f6be7af117f6f8f03b7c1994e7c2d895f7d753d5)), closes [#121](https://github.com/costajohnt/oss-scout/issues/121)
* **core:** replenish the external search budget when GitHub's window resets ([#195](https://github.com/costajohnt/oss-scout/issues/195)) ([bfbce92](https://github.com/costajohnt/oss-scout/commit/bfbce928d205107dc2611ef6660b02c2b2802f89)), closes [#119](https://github.com/costajohnt/oss-scout/issues/119)
* **core:** require a word boundary for CLA detection in CONTRIBUTING parsing ([#176](https://github.com/costajohnt/oss-scout/issues/176)) ([c7bf10a](https://github.com/costajohnt/oss-scout/commit/c7bf10aca3cc5550a9c54d6365c01939327a5a32)), closes [#128](https://github.com/costajohnt/oss-scout/issues/128)
* **core:** round-trip unknown state keys and add a migration entry point ([#193](https://github.com/costajohnt/oss-scout/issues/193)) ([1c52a6e](https://github.com/costajohnt/oss-scout/commit/1c52a6ebec5be95f7aa73e636b0a713f5e76a3bf)), closes [#137](https://github.com/costajohnt/oss-scout/issues/137)
* **core:** score the real closed-without-merge count in live vetting ([#189](https://github.com/costajohnt/oss-scout/issues/189)) ([739c395](https://github.com/costajohnt/oss-scout/commit/739c395c51ef10a7547ee343a74c5970480480b9)), closes [#125](https://github.com/costajohnt/oss-scout/issues/125)
* **core:** treat cached falsy bodies as hits and recover from orphaned 304s ([#177](https://github.com/costajohnt/oss-scout/issues/177)) ([0e6c3b0](https://github.com/costajohnt/oss-scout/commit/0e6c3b09ebd9477e8565ff8a15415ce8fcc88791)), closes [#142](https://github.com/costajohnt/oss-scout/issues/142)
* **core:** trim GITHUB_TOKEN and stop logging the raw gh error object ([#179](https://github.com/costajohnt/oss-scout/issues/179)) ([408af8a](https://github.com/costajohnt/oss-scout/commit/408af8ab6f5fe8e02ebe25e9032f08a93532f021)), closes [#136](https://github.com/costajohnt/oss-scout/issues/136)
* **core:** truthful strategiesUsed and case-insensitive repo config matching ([#184](https://github.com/costajohnt/oss-scout/issues/184)) ([deec310](https://github.com/costajohnt/oss-scout/commit/deec3108111823433c8385fa1d897ffe3e89f1fa)), closes [#130](https://github.com/costajohnt/oss-scout/issues/130)
* **core:** unique tmp path for atomic state saves ([#192](https://github.com/costajohnt/oss-scout/issues/192)) ([dada081](https://github.com/costajohnt/oss-scout/commit/dada081d80603ed0ff335fbfc9774c8b90f652ce)), closes [#140](https://github.com/costajohnt/oss-scout/issues/140)
* **gist:** prevent merge data loss with tombstones and recency tracking ([#214](https://github.com/costajohnt/oss-scout/issues/214)) ([0735c99](https://github.com/costajohnt/oss-scout/commit/0735c99563edc61909d5ab5c549bad10ec14c258))
* **mcp:** stop the 60s tool timeout firing on every default search ([#206](https://github.com/costajohnt/oss-scout/issues/206)) ([63cdbc1](https://github.com/costajohnt/oss-scout/commit/63cdbc114b296741d7469ebeb3b7f6c7ed5b2e39)), closes [#143](https://github.com/costajohnt/oss-scout/issues/143)


### Performance Improvements

* **vetting:** batch issue core fetch via GraphQL with REST fallback ([#169](https://github.com/costajohnt/oss-scout/issues/169)) ([#232](https://github.com/costajohnt/oss-scout/issues/232)) ([48c30c5](https://github.com/costajohnt/oss-scout/commit/48c30c59381243a9e3454f6404ab277190cc2989))


### Code Refactoring

* **types:** tighten exported types for the next major ([#158](https://github.com/costajohnt/oss-scout/issues/158)) ([#233](https://github.com/costajohnt/oss-scout/issues/233)) ([ca940b5](https://github.com/costajohnt/oss-scout/commit/ca940b531582e8c1fb38cdb1bd46d8014e0429ee))

## [0.11.0](https://github.com/costajohnt/oss-scout/compare/core-v0.10.0...core-v0.11.0) (2026-05-18)


### Features

* **search:** add diversityRatio counterweight to avoid echo-chamber bias ([#109](https://github.com/costajohnt/oss-scout/issues/109)) ([72376fe](https://github.com/costajohnt/oss-scout/commit/72376fe52003f0d21533ca9bad4d4ddd518f71ab))

## [0.10.0](https://github.com/costajohnt/oss-scout/compare/core-v0.9.1...core-v0.10.0) (2026-05-18)


### Features

* **search:** soft-boost ranking via preferLanguages and preferRepos ([#107](https://github.com/costajohnt/oss-scout/issues/107)) ([1e938a0](https://github.com/costajohnt/oss-scout/commit/1e938a08f51820a2a37df98f28964cb044957738))

## [0.9.1](https://github.com/costajohnt/oss-scout/compare/core-v0.9.0...core-v0.9.1) (2026-05-18)


### Bug Fixes

* **search:** fan out Phase 2 per language when combined with labels ([#105](https://github.com/costajohnt/oss-scout/issues/105)) ([5193fa6](https://github.com/costajohnt/oss-scout/commit/5193fa64061b76f5cd81482e709447c807c86278))

## [0.9.0](https://github.com/costajohnt/oss-scout/compare/core-v0.8.0...core-v0.9.0) (2026-05-10)


### Features

* add scout features subcommand ([#92](https://github.com/costajohnt/oss-scout/issues/92)) ([#93](https://github.com/costajohnt/oss-scout/issues/93)) ([d873127](https://github.com/costajohnt/oss-scout/commit/d8731279414ab59bf5c8be56b59eb37767d9fa39))
* configurable anchor threshold + split ratio for scout features ([#98](https://github.com/costajohnt/oss-scout/issues/98) [#99](https://github.com/costajohnt/oss-scout/issues/99)) ([#101](https://github.com/costajohnt/oss-scout/issues/101)) ([051766a](https://github.com/costajohnt/oss-scout/commit/051766ac3ef2537b7c571fe5398ae946ddd333b5))
* scout features follow-ups — wontfix detection, roadmap scraping, broad mode ([#95](https://github.com/costajohnt/oss-scout/issues/95) [#96](https://github.com/costajohnt/oss-scout/issues/96) [#100](https://github.com/costajohnt/oss-scout/issues/100)) ([#103](https://github.com/costajohnt/oss-scout/issues/103)) ([7daddc0](https://github.com/costajohnt/oss-scout/commit/7daddc0e9bf61eea9e890ea5360be013aa06923f))
* stalled-PR annotation in scout + scout features ([#97](https://github.com/costajohnt/oss-scout/issues/97)) ([#102](https://github.com/costajohnt/oss-scout/issues/102)) ([6f243ec](https://github.com/costajohnt/oss-scout/commit/6f243ec49740fcd2bbcad157d4f386a1a41c96d9))


### Bug Fixes

* align ROADMAP scraping with intended design ([#95](https://github.com/costajohnt/oss-scout/issues/95)) ([#104](https://github.com/costajohnt/oss-scout/issues/104)) ([e5f7ece](https://github.com/costajohnt/oss-scout/commit/e5f7ece4de160a44765f79fdc66da08da132f2df))

## [0.8.0](https://github.com/costajohnt/oss-scout/compare/core-v0.7.1...core-v0.8.0) (2026-04-26)


### Features

* distinguish cause in degraded-mode bootstrap warning ([#90](https://github.com/costajohnt/oss-scout/issues/90)) ([#91](https://github.com/costajohnt/oss-scout/issues/91)) ([b40455a](https://github.com/costajohnt/oss-scout/commit/b40455a0c6f09bac7ac1e06bf8d1656847c1a1b9))


### Bug Fixes

* add 401/rate-limit propagation guards to remaining core/ catches ([#80](https://github.com/costajohnt/oss-scout/issues/80)) ([#85](https://github.com/costajohnt/oss-scout/issues/85)) ([961e235](https://github.com/costajohnt/oss-scout/commit/961e2350b9873af93c48a556846c24ef7fde4f23))
* propagate 401/rate-limit in gist-state-store ([#88](https://github.com/costajohnt/oss-scout/issues/88)) ([#89](https://github.com/costajohnt/oss-scout/issues/89)) ([cecc393](https://github.com/costajohnt/oss-scout/commit/cecc39384f31424c40e5da1e5284c029fa3bb6a7))
* propagate 401/rate-limit through vetIssuesParallel and vetList ([#79](https://github.com/costajohnt/oss-scout/issues/79)) ([#87](https://github.com/costajohnt/oss-scout/issues/87)) ([231e559](https://github.com/costajohnt/oss-scout/commit/231e559079b5ebf42706ff3d4177b99e6fdafe7e))

## [0.7.1](https://github.com/costajohnt/oss-scout/compare/core-v0.7.0...core-v0.7.1) (2026-04-26)


### Bug Fixes

* implement getSLMTriageConfig on OssScout so vetter can read prefs ([#83](https://github.com/costajohnt/oss-scout/issues/83)) ([05b8190](https://github.com/costajohnt/oss-scout/commit/05b8190a6a871ba9f3da2350fc690a89a61a1e23))

## [0.7.0](https://github.com/costajohnt/oss-scout/compare/core-v0.6.0...core-v0.7.0) (2026-04-26)


### Features

* optional SLM pre-triage pass during issue vetting ([#81](https://github.com/costajohnt/oss-scout/issues/81)) ([1c50091](https://github.com/costajohnt/oss-scout/commit/1c5009116d0539a4b17b8fe8e06afdd0c33ecb56))

## [0.6.0](https://github.com/costajohnt/oss-scout/compare/core-v0.5.0...core-v0.6.0) (2026-04-26)


### Features

* add antiLLMPolicy scan on IssueCandidate ([#70](https://github.com/costajohnt/oss-scout/issues/70)) ([#73](https://github.com/costajohnt/oss-scout/issues/73)) ([849d10f](https://github.com/costajohnt/oss-scout/commit/849d10f74d0c140b628dc41fbfd5e60a1027efb6))
* surface linked-PR metadata on IssueCandidate ([#69](https://github.com/costajohnt/oss-scout/issues/69)) ([#71](https://github.com/costajohnt/oss-scout/issues/71)) ([343f960](https://github.com/costajohnt/oss-scout/commit/343f96005f21e845291de890bd49b229dfd9b97f))


### Bug Fixes

* propagate 401/429 in eligibility + repo-health helpers ([#74](https://github.com/costajohnt/oss-scout/issues/74)) ([#76](https://github.com/costajohnt/oss-scout/issues/76)) ([43f5397](https://github.com/costajohnt/oss-scout/commit/43f53972a31b716d39c2a9c07ae09242caa9a819))

## [0.5.0](https://github.com/costajohnt/oss-scout/compare/core-v0.4.0...core-v0.5.0) (2026-04-18)

### Features

- include open-PR repos in Phase 0 search ([#65](https://github.com/costajohnt/oss-scout/issues/65)) ([#66](https://github.com/costajohnt/oss-scout/issues/66)) ([e5af4d2](https://github.com/costajohnt/oss-scout/commit/e5af4d2950bf243e6b77ba02344b4c2c4ad80045))

## [0.4.0](https://github.com/costajohnt/oss-scout/compare/core-v0.3.0...core-v0.4.0) (2026-04-01)

### Features

- add configurable inter-phase delay for rate limit management ([#59](https://github.com/costajohnt/oss-scout/issues/59)) ([7860bf9](https://github.com/costajohnt/oss-scout/commit/7860bf9115367a156cb16042503ebfca68f6f083))

### Bug Fixes

- add rate limit delay and skip logic before broad search phase ([#60](https://github.com/costajohnt/oss-scout/issues/60)) ([8bc6f7b](https://github.com/costajohnt/oss-scout/commit/8bc6f7b3a7a0c76123a425b4916bcf9357393a08))
- don't cache empty search results to prevent rate-limit poisoning ([965a635](https://github.com/costajohnt/oss-scout/commit/965a635c893261a5c95096904736e48b20f9b4e6)), closes [#56](https://github.com/costajohnt/oss-scout/issues/56)
- harden error handling in REST search functions ([#63](https://github.com/costajohnt/oss-scout/issues/63)) ([407078f](https://github.com/costajohnt/oss-scout/commit/407078fc7dfc9520332d8e6285ca35aa383e8367))
- MCP config parity, correct SKILL.md phase order, remove dead mocks ([#64](https://github.com/costajohnt/oss-scout/issues/64)) ([71fafb4](https://github.com/costajohnt/oss-scout/commit/71fafb4c96a6e7b8974495bb9e95e7dd1d695ea8))
- reorder search phases to run broad strategy first ([#58](https://github.com/costajohnt/oss-scout/issues/58)) ([9ed7963](https://github.com/costajohnt/oss-scout/commit/9ed7963419d4a7dc56cd8e6938900b1dd17e0ea5))
- use REST API for Phase 3 maintained-repo search ([#61](https://github.com/costajohnt/oss-scout/issues/61)) ([143df21](https://github.com/costajohnt/oss-scout/commit/143df2196f01d42442708ff10aed49ff72cba425))
- use REST Issues API for Phase 0 and Phase 1 searches ([#62](https://github.com/costajohnt/oss-scout/issues/62)) ([1e66b4e](https://github.com/costajohnt/oss-scout/commit/1e66b4ed4120fbd42d657deae3c59a7d16a118f2))

## [0.3.0](https://github.com/costajohnt/oss-scout/compare/core-v0.2.1...core-v0.3.0) (2026-03-30)

### Features

- add skip list with 90-day auto-cull, search filtering, and CLI/MCP support ([#50](https://github.com/costajohnt/oss-scout/issues/50)) ([a60c0ef](https://github.com/costajohnt/oss-scout/commit/a60c0ef3cf9f9b8774e8a54f22173371cfa926c1))
- change default language filter to 'any' (all languages) ([59a803f](https://github.com/costajohnt/oss-scout/commit/59a803fdafc66b8e70d4f08568c98cdc8b8c286e))

### Bug Fixes

- address final audit findings — fake URLs, versions, SEO, edge cases ([6bb7be3](https://github.com/costajohnt/oss-scout/commit/6bb7be362952f4137d3cc50dee08858342fd3d92))
- final review cleanup — MCP name, timeout leak, dead code, error types ([9abcc6b](https://github.com/costajohnt/oss-scout/commit/9abcc6b20cb57bea823728896d49d324f6a1d4c8))
- skip list gist sync, MCP feedback, date validation ([1314aae](https://github.com/costajohnt/oss-scout/commit/1314aae1328093740be588a91164004ab30400e1))

## [0.2.1](https://github.com/costajohnt/oss-scout/compare/core-v0.2.0...core-v0.2.1) (2026-03-29)

### Bug Fixes

- address review findings — gist safety, MCP error handling, persistence ([5d1743c](https://github.com/costajohnt/oss-scout/commit/5d1743c962a0040a17aa108a7739cc267099dc7b))

## [0.2.0](https://github.com/costajohnt/oss-scout/compare/core-v0.1.1...core-v0.2.0) (2026-03-28)

### Features

- add batch vetting with vet-list command ([#21](https://github.com/costajohnt/oss-scout/issues/21)) ([60d02a5](https://github.com/costajohnt/oss-scout/commit/60d02a5825d4f3f779c50a8eb50bea31a08b4177))
- add config command to view and update preferences ([#16](https://github.com/costajohnt/oss-scout/issues/16)) ([a83e2c7](https://github.com/costajohnt/oss-scout/commit/a83e2c7206f117bc5bf73c48a3a25ee1437e7bce))
- add configurable search strategy selection ([#19](https://github.com/costajohnt/oss-scout/issues/19)) ([88856ec](https://github.com/costajohnt/oss-scout/commit/88856ec331b68c7d54f14ce8f379d5f25d10d6bc))
- add first-run bootstrap for starred repos and PR history ([#18](https://github.com/costajohnt/oss-scout/issues/18)) ([ca62ac8](https://github.com/costajohnt/oss-scout/commit/ca62ac88ca9dbd6823c18e0b083c4e584a9582f3)), closes [#5](https://github.com/costajohnt/oss-scout/issues/5)
- add interactive setup command and local state persistence ([#15](https://github.com/costajohnt/oss-scout/issues/15)) ([889d5a9](https://github.com/costajohnt/oss-scout/commit/889d5a9fce333c027f09fd3ace71b62a16f5a195))
- implement gist-backed state persistence ([#24](https://github.com/costajohnt/oss-scout/issues/24)) ([f74041a](https://github.com/costajohnt/oss-scout/commit/f74041a9033e15509f05943d370c6002a6609152)), closes [#8](https://github.com/costajohnt/oss-scout/issues/8)
- initial extraction of oss-scout from oss-autopilot ([c9f52e9](https://github.com/costajohnt/oss-scout/commit/c9f52e92ecb337a68a4a5d7bea86b3101b434822))
- persist search results and add results command ([#17](https://github.com/costajohnt/oss-scout/issues/17)) ([27d6582](https://github.com/costajohnt/oss-scout/commit/27d6582a75ef6cc91134a1fb8c85ab87ff066aae))

### Bug Fixes

- add excludeOrgs support, update CLAUDE.md, publish MCP server ([214f6bd](https://github.com/costajohnt/oss-scout/commit/214f6bd672143f4cb32e06176ef8178bc7d666e7))
- address code review findings from pr-review-toolkit ([ca897a4](https://github.com/costajohnt/oss-scout/commit/ca897a4675a6f6b7249de1b65719ec40b1821dcc))
- correct plugin docs, add MCP validation, extract CLI error handler ([0a5ba37](https://github.com/costajohnt/oss-scout/commit/0a5ba379e7aad32d9b436403e311aa0f4524081d))
- improve error handling in state persistence and bootstrap ([#25](https://github.com/costajohnt/oss-scout/issues/25)) ([65a6064](https://github.com/costajohnt/oss-scout/commit/65a606494673f297abfb0431fd719b165f5b0cf5))
