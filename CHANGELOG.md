# Changelog

## [0.16.0](https://github.com/xtr-dev/payload-billing/compare/v0.15.1...v0.16.0) - 2026-12-13

### Breaking
- require @mollie/api-client 4 ([#175](https://github.com/xtr-dev/payload-billing/issues/175)) ([b9af661](https://github.com/xtr-dev/payload-billing/commit/b9af661d614d6fcfadcf0f0253aead22f44c8614))

### Fixes
- draw the test provider's payment id from the system's random source ([#173](https://github.com/xtr-dev/payload-billing/issues/173)) ([205b85a](https://github.com/xtr-dev/payload-billing/commit/205b85afc82cd116a08b8da8c6cfa6b1f0fa1525))

### Other
- name the 0.16.0 section in the upgrade guide ([#181](https://github.com/xtr-dev/payload-billing/issues/181)) ([72c1099](https://github.com/xtr-dev/payload-billing/commit/72c10991e59d9f58d307da5e044e2e1461be4aaf))
- **deps:** clear the open Dependabot alerts on development dependencies ([#172](https://github.com/xtr-dev/payload-billing/issues/172)) ([702768e](https://github.com/xtr-dev/payload-billing/commit/702768e689da79e8bb92af4f5ec2884264b7818b))
- limit the PR workflow's token permissions and add a Dependabot configuration ([#171](https://github.com/xtr-dev/payload-billing/issues/171)) ([1684d02](https://github.com/xtr-dev/payload-billing/commit/1684d02459b08218be203838bef1b167a714820c))

## [0.15.1](https://github.com/xtr-dev/payload-billing/compare/v0.15.0...v0.15.1) - 2026-12-13

### Fixes
- make the test provider's checkout page usable with the keyboard ([#170](https://github.com/xtr-dev/payload-billing/issues/170)) ([923d6da](https://github.com/xtr-dev/payload-billing/commit/923d6da5e6c3360872b0eb75006a32d14cc1ed62))
- keep the test provider's status answer consistent and fail refunds with an unknown testScenario ([#169](https://github.com/xtr-dev/payload-billing/issues/169)) ([51f3110](https://github.com/xtr-dev/payload-billing/commit/51f3110136b75f5f280a7e93d71b33c7980e3d33))

## [0.15.0](https://github.com/xtr-dev/payload-billing/compare/v0.14.1...v0.15.0) - 2026-12-12

### Breaking
- make the provider SDKs optional peer dependencies ([#167](https://github.com/xtr-dev/payload-billing/issues/167)) ([b73ce83](https://github.com/xtr-dev/payload-billing/commit/b73ce83815769514860aebbb4f415bfacdf7dd17))
- remove the mapMollieStatusToPaymentStatus export ([#166](https://github.com/xtr-dev/payload-billing/issues/166)) ([c0cc1be](https://github.com/xtr-dev/payload-billing/commit/c0cc1beef481d20583f05307c80bace41b0632d3))

### Features
- export RefundPaymentArgs ([#164](https://github.com/xtr-dev/payload-billing/issues/164)) ([36fb786](https://github.com/xtr-dev/payload-billing/commit/36fb786e9064b3610ff68abea3b658c1e09719f4))

### Fixes
- stop publishing declaration maps that point at unpublished sources ([#163](https://github.com/xtr-dev/payload-billing/issues/163)) ([6c0ba7c](https://github.com/xtr-dev/payload-billing/commit/6c0ba7c458de60c9ac55a359734c6e5aa1bb3eeb))

### Other
- name the 0.15.0 section in the upgrade guide ([#168](https://github.com/xtr-dev/payload-billing/issues/168)) ([87f9e99](https://github.com/xtr-dev/payload-billing/commit/87f9e997ab5eec14a1f7907a29799e7a2148aa33))

## [0.14.1](https://github.com/xtr-dev/payload-billing/compare/v0.14.0...v0.14.1) - 2026-12-12

### Other
- name the author xtr.dev without an email address ([#165](https://github.com/xtr-dev/payload-billing/issues/165)) ([58d061d](https://github.com/xtr-dev/payload-billing/commit/58d061d593f9ccd689d9851d3581d40a948b070f))
- remove the template's example Playwright test ([#162](https://github.com/xtr-dev/payload-billing/issues/162)) ([10ac8cf](https://github.com/xtr-dev/payload-billing/commit/10ac8cf445d92dab597e383c69a5dc71f6fb3bcb))
- add knip, remove unused files and dependencies, stop publishing tsbuildinfo ([#161](https://github.com/xtr-dev/payload-billing/issues/161)) ([8ced971](https://github.com/xtr-dev/payload-billing/commit/8ced971cf50887848c7c26ddce8a4d2510afb3c5))
- fix README claims and forward references found in a copy review ([#160](https://github.com/xtr-dev/payload-billing/issues/160)) ([8d2bdf2](https://github.com/xtr-dev/payload-billing/commit/8d2bdf2e35e8cbf1fa00f0f82e7e54182a45c260))

## [0.14.0](https://github.com/xtr-dev/payload-billing/compare/v0.13.0...v0.14.0) - 2026-12-12

### Breaking
- do not store the Stripe client secret in providerData ([#158](https://github.com/xtr-dev/payload-billing/issues/158)) ([d10e37c](https://github.com/xtr-dev/payload-billing/commit/d10e37c103eeed77ac345a015d64be68e8179ef8))
- keep the payment's return token out of providerData ([#157](https://github.com/xtr-dev/payload-billing/issues/157)) ([f0fe15b](https://github.com/xtr-dev/payload-billing/commit/f0fe15be0d6187fd3548a4dbee6cd47a3b7d3457))

### Other
- name the 0.14.0 section in UPGRADING ([#159](https://github.com/xtr-dev/payload-billing/issues/159)) ([9f8ae92](https://github.com/xtr-dev/payload-billing/commit/9f8ae925dfdfe97bdd459c6577b239709e3180b0))

## [0.13.0](https://github.com/xtr-dev/payload-billing/compare/v0.12.0...v0.13.0) - 2026-12-12

### Breaking
- store an authorised Stripe payment that waits for capture as pending ([#155](https://github.com/xtr-dev/payload-billing/issues/155)) ([81121ec](https://github.com/xtr-dev/payload-billing/commit/81121ec945f045ccfd6c0142b282c5bd20b7f39b))

### Features
- **stripe:** syncPayment, so syncPaymentFromProvider and the expiry sweep cover Stripe ([#154](https://github.com/xtr-dev/payload-billing/issues/154)) ([ec814f1](https://github.com/xtr-dev/payload-billing/commit/ec814f1904fc28d0de5512943425dbff01ad8819))

### Other
- name the 0.13.0 section in UPGRADING ([#156](https://github.com/xtr-dev/payload-billing/issues/156)) ([5cb0803](https://github.com/xtr-dev/payload-billing/commit/5cb0803dd9c4d0cb54cc3b816f2ed8b18b17defc))

## [0.12.0](https://github.com/xtr-dev/payload-billing/compare/v0.11.2...v0.12.0) - 2026-12-12

### Breaking
- refuse a payment for a settled invoice, report double payments, expire pending payments ([#151](https://github.com/xtr-dev/payload-billing/issues/151)) ([eeffdea](https://github.com/xtr-dev/payload-billing/commit/eeffdeadfaaa8b5c42883207eb3d21bdd5c8fd1d))

### Other
- name the 0.12.0 section in UPGRADING ([#153](https://github.com/xtr-dev/payload-billing/issues/153)) ([d3eb60c](https://github.com/xtr-dev/payload-billing/commit/d3eb60c531829d33417d69bae99f183ce118cb41))
- make the README's warnings findable ([#152](https://github.com/xtr-dev/payload-billing/issues/152)) ([165a030](https://github.com/xtr-dev/payload-billing/commit/165a030b4f10c627fd26545f4c9faf456870bc23))

## [0.11.2](https://github.com/xtr-dev/payload-billing/compare/v0.11.1...v0.11.2) - 2026-12-11

### Fixes
- keep status required in the generated types ([#149](https://github.com/xtr-dev/payload-billing/issues/149)) ([c3bd112](https://github.com/xtr-dev/payload-billing/commit/c3bd11244620ccf48d465ae55ed89f8e52e35eb0))

### Other
- name the 0.11.2 section and say what 0.11.1 contained ([#150](https://github.com/xtr-dev/payload-billing/issues/150)) ([b88c56c](https://github.com/xtr-dev/payload-billing/commit/b88c56cb7eaa4e98410805fb5109e115f9b4750e))

## [0.11.1](https://github.com/xtr-dev/payload-billing/compare/v0.11.0...v0.11.1) - 2026-12-11

### Breaking
- make status optional in the generated types ([#146](https://github.com/xtr-dev/payload-billing/issues/146)) ([60cae75](https://github.com/xtr-dev/payload-billing/commit/60cae75e09ef0e6e07d4df0da6f0f2bf3287c9c8))

### Fixes
- depend on @xtr-dev/payload-tx ^0.2.0 ([#147](https://github.com/xtr-dev/payload-billing/issues/147)) ([0baa1f7](https://github.com/xtr-dev/payload-billing/commit/0baa1f71c43029e412cae5c550c3b278273eb893))
- build with the status validator imported from payload's main entry ([#148](https://github.com/xtr-dev/payload-billing/issues/148)) ([9c5b7a3](https://github.com/xtr-dev/payload-billing/commit/9c5b7a39ad7db6f389ed8812737fb90fce8d69fe))
- validate a payment before calling the provider, list custom provider keys, unique invoice numbers ([#145](https://github.com/xtr-dev/payload-billing/issues/145)) ([760c020](https://github.com/xtr-dev/payload-billing/commit/760c020493dc32d1a36c4f46816562cf428648fb))

### Other
- link the docs badge to plugins.xtr.dev ([#144](https://github.com/xtr-dev/payload-billing/issues/144)) ([a2fb3ff](https://github.com/xtr-dev/payload-billing/commit/a2fb3fff31e2bb9da1b7f26ce22c50411760f7ce))
- name the package author xtr.dev ([#143](https://github.com/xtr-dev/payload-billing/issues/143)) ([823de2c](https://github.com/xtr-dev/payload-billing/commit/823de2ca33d109d294372a731a8f69b60b0a5df0))
- add the MIT LICENSE file, copyright xtr.dev ([#142](https://github.com/xtr-dev/payload-billing/issues/142)) ([7713596](https://github.com/xtr-dev/payload-billing/commit/771359667d16e0871eb4425b406cf66f02292860))
- title the README "Payload Billing" ([#141](https://github.com/xtr-dev/payload-billing/issues/141)) ([f5d9548](https://github.com/xtr-dev/payload-billing/commit/f5d9548012b7f451cc8c2a7cca7569989f66943c))
- README logo, badges and screenshots ([#140](https://github.com/xtr-dev/payload-billing/issues/140)) ([3b82e98](https://github.com/xtr-dev/payload-billing/commit/3b82e98e63d412591c6fc78fa9abc4e75bb254d8))

## [0.11.0](https://github.com/xtr-dev/payload-billing/compare/v0.10.0...v0.11.0) - 2026-12-11

### Breaking
- retry failed webhooks, answer refusals with 400, and keep closed invoices closed ([#138](https://github.com/xtr-dev/payload-billing/issues/138)) ([391445a](https://github.com/xtr-dev/payload-billing/commit/391445af250f8a961f82cb32babf48408e1115ec))

### Other
- name the 0.11.0 section in the upgrade guide ([#139](https://github.com/xtr-dev/payload-billing/issues/139)) ([90dcf72](https://github.com/xtr-dev/payload-billing/commit/90dcf72f2cf41132b078ea749abd025ade42fdec))
- answer the README's open questions from the line-by-line review ([#137](https://github.com/xtr-dev/payload-billing/issues/137)) ([7f1188b](https://github.com/xtr-dev/payload-billing/commit/7f1188b3839fd388022b9a72a2cbe171409b87fe))
- shorten the README to a runnable path and move reference material to docs/ ([#136](https://github.com/xtr-dev/payload-billing/issues/136)) ([7fb62a5](https://github.com/xtr-dev/payload-billing/commit/7fb62a50873407a7b0ad81f905d0fcdaeabd6138))

## [0.10.0](https://github.com/xtr-dev/payload-billing/compare/v0.9.1...v0.10.0) - 2026-12-11

### Breaking
- **test-provider:** refuse to run in production and act on test payments only ([#135](https://github.com/xtr-dev/payload-billing/issues/135)) ([b8b6a89](https://github.com/xtr-dev/payload-billing/commit/b8b6a8997578444d6afbcf08a4a50f0bf3c8179c))
- **invoices:** mark an invoice paid only when its payment covers it, and stop settling payments from invoices ([#134](https://github.com/xtr-dev/payload-billing/issues/134)) ([9c856c2](https://github.com/xtr-dev/payload-billing/commit/9c856c29781b97163e31ddaf1e6887b935ad0b5f))

### Other
- rewrite the README around a runnable quick start, provider matrix and security defaults ([#133](https://github.com/xtr-dev/payload-billing/issues/133)) ([36a1c1d](https://github.com/xtr-dev/payload-billing/commit/36a1c1d247caf88523252a560a86d61df25a04e4))

## [0.9.1](https://github.com/xtr-dev/payload-billing/compare/v0.9.0...v0.9.1) - 2026-12-11

### Fixes
- **refunds:** refuse refunds a provider cannot issue instead of leaving them pending ([#132](https://github.com/xtr-dev/payload-billing/issues/132)) ([dad95ba](https://github.com/xtr-dev/payload-billing/commit/dad95bacaeef0a5cf12859bcfa3a71f982d0ed7d))
- **payments:** write only one of two simultaneous provider updates on Postgres and SQLite, and move transaction checks to @xtr-dev/payload-tx ([#131](https://github.com/xtr-dev/payload-billing/issues/131)) ([952aa46](https://github.com/xtr-dev/payload-billing/commit/952aa46ba4bc44f42ebcb063352da2b3f5161204))

## [0.9.0](https://github.com/xtr-dev/payload-billing/compare/v0.8.1...v0.9.0) - 2026-12-11

### Features
- **payments:** ignore the refund list 0.7.0 stored on MongoDB and add removeStoredPaymentRefunds ([#130](https://github.com/xtr-dev/payload-billing/issues/130)) ([2cc276e](https://github.com/xtr-dev/payload-billing/commit/2cc276e834769d907b634d6ec6d81ac11ef8b4d7))

## [0.8.1](https://github.com/xtr-dev/payload-billing/compare/v0.8.0...v0.8.1) - 2026-12-11

### Fixes
- **refunds:** count every refund when several of one payment succeed at the same moment ([#129](https://github.com/xtr-dev/payload-billing/issues/129)) ([254947b](https://github.com/xtr-dev/payload-billing/commit/254947b65f71d2e8ae2cf2a0ea6ef90e613d242e))

## [0.8.0](https://github.com/xtr-dev/payload-billing/compare/v0.7.0...v0.8.0) - 2026-12-10

### Breaking
- **payments:** derive payment.refunds with a join field ([#126](https://github.com/xtr-dev/payload-billing/issues/126)) ([8ad99ee](https://github.com/xtr-dev/payload-billing/commit/8ad99eea6a5fe1e48d327f0a96ed94d4e2828ab2))
- run hook side effects inside the request's transaction ([#124](https://github.com/xtr-dev/payload-billing/issues/124)) ([21a6a71](https://github.com/xtr-dev/payload-billing/commit/21a6a71dd7ca02aa2dacb8f16228810664ba2e25))

### Fixes
- **refunds:** parallel refundPayment calls with one idempotency key return one refund on MongoDB ([#128](https://github.com/xtr-dev/payload-billing/issues/128)) ([cf45a42](https://github.com/xtr-dev/payload-billing/commit/cf45a4268b2a7bc7df0c2145dbedf77839fe6f70))
- save a payment, invoice or refund whose related document no longer exists ([#125](https://github.com/xtr-dev/payload-billing/issues/125)) ([db5d007](https://github.com/xtr-dev/payload-billing/commit/db5d00710e2bf1a0020a83d60cb4c4fc433d09cf))

### Other
- run the integration tests on a MongoDB replica set ([#127](https://github.com/xtr-dev/payload-billing/issues/127)) ([14362be](https://github.com/xtr-dev/payload-billing/commit/14362beb4b1d932d6bba5b827f96cd71df3600fd))
- run the integration tests on Postgres ([#123](https://github.com/xtr-dev/payload-billing/issues/123)) ([188a8d8](https://github.com/xtr-dev/payload-billing/commit/188a8d8169ace185556ec551a3c258c41f97c2cf))

## [0.7.0](https://github.com/xtr-dev/payload-billing/compare/v0.6.0...v0.7.0) - 2026-11-28

### Features
- **invoices:** add discountAmount so an invoice can show a discount ([#122](https://github.com/xtr-dev/payload-billing/issues/122)) ([ae75c83](https://github.com/xtr-dev/payload-billing/commit/ae75c8355b05f50da3833546c081e4903bd41572))
- **invoices:** accept guest invoices when a customerInfoExtractor is configured ([#121](https://github.com/xtr-dev/payload-billing/issues/121)) ([ab03567](https://github.com/xtr-dev/payload-billing/commit/ab035672f4d65093917d8eb2b9560edabc0c7453))

## [0.6.0](https://github.com/xtr-dev/payload-billing/compare/v0.5.1...v0.6.0) - 2026-11-27

### Breaking
- remove the placeholder /client and /rsc exports ([#119](https://github.com/xtr-dev/payload-billing/issues/119)) ([84a4d5d](https://github.com/xtr-dev/payload-billing/commit/84a4d5d50853512b0525ecebb701d8ab0855c1ff))

### Other
- replace the pre-release warning with a v0.x note ([#120](https://github.com/xtr-dev/payload-billing/issues/120)) ([9f0ede9](https://github.com/xtr-dev/payload-billing/commit/9f0ede9b467e81510234cf38acba1d9edefb84c5))

## [0.5.1](https://github.com/xtr-dev/payload-billing/compare/v0.5.0...v0.5.1) - 2026-11-27

### Fixes
- **stripe:** stop sending return_url when creating the PaymentIntent ([#117](https://github.com/xtr-dev/payload-billing/issues/117)) ([475d404](https://github.com/xtr-dev/payload-billing/commit/475d404bfd39e8ca7d5afc0c989c152713ab4f1d))

### Other
- **stripe:** deprecate the ignored webhookUrl option ([#118](https://github.com/xtr-dev/payload-billing/issues/118)) ([d9f4e2c](https://github.com/xtr-dev/payload-billing/commit/d9f4e2c58c4d807351a18cd703fe0790adb55b75))
- audit README and docs for accuracy and brevity ([#116](https://github.com/xtr-dev/payload-billing/issues/116)) ([8e1ed1a](https://github.com/xtr-dev/payload-billing/commit/8e1ed1abd1e42a3cdc41237c8e89bc5a548e3759))

## [0.5.0](https://github.com/xtr-dev/payload-billing/compare/v0.4.0...v0.5.0) - 2026-11-26

### Features
- **refunds:** send admin-created refunds through Payload's jobs queue ([#115](https://github.com/xtr-dev/payload-billing/issues/115)) ([7f57523](https://github.com/xtr-dev/payload-billing/commit/7f57523e4aa84a93aa0eeb2c1cf48e6ebde81c48))

### Fixes
- **test-provider:** return to the site on every final outcome and honour delay 0 ([#114](https://github.com/xtr-dev/payload-billing/issues/114)) ([62e7f3c](https://github.com/xtr-dev/payload-billing/commit/62e7f3ca34fe1e09601cf6331641b32234f7e8b1))

## [0.4.0] - 2026-11-25

### Features
- {returnToken} placeholder in payment redirect URLs ([#104](https://github.com/xtr-dev/payload-billing/issues/104)) ([4982a9a](https://github.com/xtr-dev/payload-billing/commit/4982a9a91903024bd3f341d319e4e2b4f091291f))
- export syncPaymentFromProvider (and the Mollie status mapping) ([#103](https://github.com/xtr-dev/payload-billing/issues/103)) ([866f3d8](https://github.com/xtr-dev/payload-billing/commit/866f3d832a3ee199ef9c571cb89b320af5bd8db1))

### Fixes
- **deps:** align all @payloadcms packages with payload 3.90.0 ([#111](https://github.com/xtr-dev/payload-billing/issues/111)) ([d29d7fa](https://github.com/xtr-dev/payload-billing/commit/d29d7faa3fb1ac2f53325d928cbfdd8f32da8e72))
- allow stripe 19-22 as a peer and loosen the apiVersion type ([#35](https://github.com/xtr-dev/payload-billing/issues/35)) ([308d629](https://github.com/xtr-dev/payload-billing/commit/308d629501faae2f6cedf7929eaa210caf29bf94))
- read a runtime server URL before NEXT_PUBLIC_SERVER_URL ([#102](https://github.com/xtr-dev/payload-billing/issues/102)) ([f5a61ef](https://github.com/xtr-dev/payload-billing/commit/f5a61efa8ee4171a77eebc66394c04240322f999))
- never move a settled payment back, check the version in the database ([#101](https://github.com/xtr-dev/payload-billing/issues/101)) ([c0ca356](https://github.com/xtr-dev/payload-billing/commit/c0ca356cc3a4dbf68d7c3196eb7ea8ce01b35a92))
- page refund sweeps through every row, add a manual (hold) flag ([#110](https://github.com/xtr-dev/payload-billing/issues/110)) ([ae154f0](https://github.com/xtr-dev/payload-billing/commit/ae154f06a24221100bd809637fc9fb2933749c6c))
- **types:** use Id for refund ids and stop requiring invoice number ([#100](https://github.com/xtr-dev/payload-billing/issues/100)) ([680623f](https://github.com/xtr-dev/payload-billing/commit/680623fcccd873f4fee2ae932b8257b4c0f28141))

### Other
- release through the shared workflow with xtr-dev/changelog ([#113](https://github.com/xtr-dev/payload-billing/issues/113)) ([54762fd](https://github.com/xtr-dev/payload-billing/commit/54762fde2ababa62b57e6acb5f495ae2ed92083d))
- refunds section no longer claims open default access ([#112](https://github.com/xtr-dev/payload-billing/issues/112)) ([dd29671](https://github.com/xtr-dev/payload-billing/commit/dd2967152e8c73a0e5f94c65cbdf77c8184ccd92))
- **deps:** bump the npm_and_yarn group across 1 directory with 15 updates ([#109](https://github.com/xtr-dev/payload-billing/issues/109)) ([cec1820](https://github.com/xtr-dev/payload-billing/commit/cec18209beb69bfb3f8ba80129c87d5ace068896))
