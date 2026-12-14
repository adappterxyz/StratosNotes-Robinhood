# Status: what is deployed and what has run

**As of 2026-12-11.** Testnets only; the contracts are not audited. This page is the record across networks and
assets. Every address below is read from `deployments/`; every outcome was read from the chain or the bots' logs.

## Networks

| Network | Role | Live since | Record |
|---|---|---|---|
| Robinhood Chain testnet (46630) | home chain for notes | 2026-10-25 | `deployments/robinhood-testnet.json` |
| Base Sepolia (84532) | home chain for notes; the hub that sells a Base note to Solana | 2026-11-07 (hub 2026-12-04, with in-kind claims 2026-12-08) | `deployments/base-sepolia.json`, `deployments/solana/devnet.json` (`access`) |
| BNB Chain testnet (97) | home chain for notes | 2026-11-17 | `deployments/bnb-testnet.json` |
| Solana devnet | collateral for Base notes; investors buy and are paid here | 2026-12-03 (collateral), 2026-12-04 (investing) | `deployments/solana/devnet.json` |

The site (https://notes.markets) is one Cloudflare Worker serving the landing page, the app and the API for all of
them. Chainlink CRE runs in Chainlink's simulator with `--broadcast`, writing real testnet transactions.

## Where a note can reach

A note lives on one chain; its collateral and its investors can be somewhere else. The interactive version of these
two tables is at https://notes.markets/reach/ (source: `landing/public/reach/index.html`): pick the note's chain, the
collateral's chain and the investor's chain, and it says what happens and whether it has run.

**Where the collateral can be**

| Collateral is on | For a note on | State |
|---|---|---|
| The note's own chain | Base, Robinhood Chain or BNB Chain | Run live. Base note 4 pledged a stock token (TSLAc); the notes on Robinhood Chain and BNB Chain pledged cash, and their stock tokens are offered in the app but not yet pledged on the current engines |
| Solana devnet (TSLAx) | Base | Run live: Base notes 1 to 3 |
| Solana devnet | Robinhood Chain or BNB Chain | Not available: the Solana vault's receipts are minted on Base only |
| Base (TSLAc) | Robinhood Chain or BNB Chain | Run live on 2026-12-11: Robinhood Chain note 9 and BNB Chain note 9, each backed by 0.5 TSLAc locked on Base; the receipts arrived about 20 minutes after locking |
| Robinhood Chain (TSLA) or BNB Chain (TSLAB) | Either of the other two EVM chains | Run live on 2026-12-11 for all four pairs: Base notes 7 and 8, Robinhood Chain note 10 and BNB Chain note 10, each backed by 0.5 of a stock token locked on another chain. The tokens went back to the issuer on the chain they were locked on; after Base note 8 defaulted, its holder was paid in TSLAB on BNB Chain |

**Where an investor can buy and be paid**

| Investor is on | Notes they can buy | Paid | State |
|---|---|---|---|
| The note's own chain | Any note on that chain | There, in its currency (USDC on Base, USDG on Robinhood Chain, test USDT on BNB Chain), with no fee; in the collateral after a default | Run live on all three |
| Solana devnet | Base notes the issuer has opened to Solana | On Solana in USDC, less the 0.10 USDC route fee per claim; in the collateral (TSLAx) after a default | Run live: both kinds of payout |
| Solana devnet | Notes on Robinhood Chain or BNB Chain the issuer has opened to Solana | Paid for on Solana in USDC. Claims are paid on the note's chain, in its currency, to an address the holder names: there is no route or float to Solana from these two chains | Deployed 2026-12-14 (one Solana program serves all three chains). Not run live yet: BNB Chain note 11 was opened to Solana at 17:06 UTC that day and Chainlink's testnet network had not delivered the message 75 minutes later (CCIP message `0xfaa13387…b4e2`) |
| Another of the three EVM chains | Notes of either other chain that the issuer has opened to it | There, in that chain's currency, from notes.markets' own float on it, less a fee of 0.10 per claim; after a default, in the collateral to an address on the note's chain | Run live for all six pairs: Base note 5 (2026-12-10), Base note 6 and note 9 on Robinhood Chain and BNB Chain (2026-12-11) |

## Contracts

| | Robinhood Chain testnet | Base Sepolia | BNB Chain testnet |
|---|---|---|---|
| Note engine (`FlowEngine`) | `0xCba17Fe422220AeCa3EE06D15BE4aA5a1F06D4eE` | `0x37184A9D436B9e8F2225cAFd5474E60A5d18FDEb` | `0x37184A9D436B9e8F2225cAFd5474E60A5d18FDEb` |
| Lens (`NotesLens`) | `0x57eE8461D4551cf22E1973E010C5c8b4f535C858` | `0xF486dfaa1111Dd20B931b304Ec7d0B967463a086` | `0xF486dfaa1111Dd20B931b304Ec7d0B967463a086` |
| Email verifier | `0xBbAb30Cf49862BAfEb37a405D08949E81045093f` | the same | the same |
| Report forwarder (Chainlink's mock forwarder) | `0x0b93082D9b3C7C97fAcd250082899BAcf3af3885` | `0x82300bd7c3958625581cc2F77bC6464dcEcDF3e5` | `0xA238e42cb8782808DBb2F37E19859244ec4779B0` |
| Cash | USDG `0x7E955252E15c84f5768B83c41a71F9eba181802F` | USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | test USDT `0x76125A9d2321505b841771ad3f1a1A30Ae58FbCF` |
| Collateral gateway (`HomeGateway`) | `0xA6e162CfA848B53a6Bf28dB338BE6F84dcAaB939` | `0x5Daa05c6D9866AEC94D7E73462e09F8bC40C6fcD` | `0x63424c1df913a64db697e780c5293e95194489b1` |
| Vaults for the other chains' notes (`RemoteVault`) | Base notes `0xd47ef8947b09E1acc6642815c4d6b46E624Adf02`, BNB notes `0x39cdE90739D96103F960059eaffd2c322DD69b84` | Robinhood notes `0xC7cdfBfE828E99b9bdF14CF1aBaA49b44922c8A6`, BNB notes `0xA1C0A6c72d07D885e2b91ecaD4AabE758F446C35` | Base notes `0x072195d31BECb340506c52B4ac87Aa0a185fE843`, Robinhood notes `0xC4fc65Eee16b9cDC44c07057D1FFE2771645a545` |
| CCIP router | `0x30D197C6F5bE050D5525dD94d01760FaCdB67e7C` | `0xD3b06cEbF099CE7DA4AcCf578aaebFDBd6e88a93` | `0xE1053aE1857476f36A3C62580FF9b016E8EE8F6f` |

Base Sepolia only, for Solana:

| Contract | Address |
|---|---|
| Collateral gateway v3 (`HomeGatewayV3`) | `0x50F3f98473e916E8B30308EFCa9c256A1546Bb0d` |
| Cash route (`CcipTokenRoute`, USDC over CCIP), used by the Base hub below | `0x7E0Df0A9B768695Bc9E8f917a2611BCb8b288fcB` |

Selling notes to investors on other chains (records: `deployments/spokes/<home>.json`, `deployments/floats.json`,
`deployments/solana/devnet.json`). Each chain has a hub for its own notes, a desk for each other chain's notes, and
one float that both takes cash for claims paid elsewhere and pays the claims other chains send it. Each hub also
serves Solana, through the one `notes_access` program there. These hubs and desks are from 2026-12-14: they can
cancel a subscription that got no answer.

| | Robinhood Chain testnet | Base Sepolia | BNB Chain testnet |
|---|---|---|---|
| `NoteHub` | `0x2b1507987796AC59283700882753f8fd3d6ce726` | `0x3b51a9da2aC8ffBF150ae83097dFB71b0794dd07` | `0xfb06B1f5c44D204A820E36DFe953167C422B7A3F` |
| Hub gateway (`HomeGatewayV3`) | `0x872711F916B5E2610d85078f648a025F43c76b98` | `0x320249090C6E9C36faEfd46b5Dd7AA8781CDcEf3` | `0x82Ec64Bb2D1bcC22298c4086A492Ea6C8dE183b3` |
| Float (`FloatRoute`) | `0xbaEF4C3D7177e6B1930D8854228724E3910268A6` | `0x81E6205e1Fa191B791e24E02d59ecD4256fE4e73` | `0xedfF29F269A7E57b7546811f50B04Db2eC17fD07` |
| Desk (`SpokeDesk`) for Robinhood Chain notes |  | `0x39cdE90739D96103F960059eaffd2c322DD69b84` | `0x860198A24B11511e5aa297507120858026cf41EC` |
| Desk for Base notes | `0xb05d5e2C7087bAa4aac5F7115032d75674338FA7` |  | `0x1e656E474179FA0aAc72E43922d6355077d3FFC4` |
| Desk for BNB Chain notes | `0xE2f36E824Cf68638B3C0feAe1849BdF713A2ecF0` | `0x727c8B170E027f3Eef99458D2708a7B6F3cbd1Db` |  |

The hubs, hub gateways and desks before them (to 2026-12-14) stay on their chains with the notes sponsored there
(Base notes 2, 3, 5, 6 and 7, Robinhood Chain note 9, BNB Chain note 9); the app and the Solana program no longer
use them (`deployments/spokes/previous/`):

| | Robinhood Chain testnet | Base Sepolia | BNB Chain testnet |
|---|---|---|---|
| `NoteHub` | `0x364cF7b108B24B0795EA42650221d5Af1b40c8Ee` | `0x40153C9fA6BEB2aa4E4A8B40385CDa896008F2b2` | `0x229c9C2B82099477C506CBcb9b727c83aC61DEC9` |
| Hub gateway | `0x2c580EB1850D3DeF0F58732E4021a8611b890EA4` | `0xc74EA0510B94a1c32660FbBd4ac74073F432599E` | `0x544fe31558Ed7d3C114310f070091886A1dCbf99` |
| Desk for Robinhood Chain notes |  | `0xee4F56DaCf0f6Cb3795418DAF69ABbccA47de4c2` | `0xd089440108a078Ff03997728cdF006D96A3Ca5a2` |
| Desk for Base notes | `0x2B953543dF04F2578e423b4F10de42dB9199085D` |  | `0x09f4688404b2b695DD8cDa9f3Aa67Da5A7f0A4c4` |
| Desk for BNB Chain notes | `0x13c11c1dC02f3eF0aa50b7a5242cF51f1227c68B` | `0x07C92B1512DBb4673c452B209AdE0D2fB253d4C4` |  |
| Earliest Base hub, gateway and route (2026-12-04 to 2026-12-08; note 1 was sold through it) | | `0xbDA4Cc537e698c3F189ad48D8a966E750ab90E2e`, `0x66db905729dF99a39DbAa5fC6986FC75294D393E`, `0x53A0450fAE2F98B02f9cFC975324EdB90de0E17E` | |

Solana devnet:

| Program or account | Address |
|---|---|
| `notes_vault` (collateral) | `7sMtYjq1ftNAWJKp524LYhUJsyjNyrb6dGtENyn6KHPY` |
| `notes_access` (buying and claiming) | `9dm1LhMm1BiRTjBbZbz9FqEtToj8rDT4SvDmwqUrnt8T` |
| Cash: Circle's devnet USDC | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` |
| CCIP router | `Ccip842gzYHhvdDkSyi2YVCoAWPbYJoApMFzSxQroE9C` |

The receipt tokens for collateral locked on another chain (about forty) are in `deployments/crosschain/<home>.json`.

## Stock tokens

| Network | Tokens | What they are |
|---|---|---|
| Robinhood Chain testnet | TSLA `0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E`, AMZN `0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02`, AMD `0x71178BAc73cBeb415514eB542a8995b82669778d`, PLTR `0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0` (NFLX `0x3b8262A63d25f0477c4DDE23F83cfe22Cb768C93`, held only: no feed) | Robinhood's own testnet stock tokens |
| Base Sepolia | TSLAc `0xA1d0c4af9036f16a92fb26C47502494d393E6aeb`, AMZNc `0xC30E1Aa84c2344E0C94A8872e11D630C81339c9B`, NVDAc `0xC22886C920E9B51A0F16e11C90B155921E955C9D`, AAPLc `0xAd47c568D3e058292f6b0CC130385034C65C5758`, MSFTc `0x3c4c95F15F7F6E877bbC8D84f57cE48571a001F1`, METAc `0x5DBB2f20834236926Fe7826156b39a4a86A7d6A5`; faucet `0x5724c3362795733F7906826Bfaa71b758A13eeB3` | notes.markets' stand-ins for Coinbase's B20 tokens, which exist on Base mainnet only ([BASE-STOCKS.md](BASE-STOCKS.md)) |
| BNB Chain testnet | TSLAB `0x5Daa05c6D9866AEC94D7E73462e09F8bC40C6fcD`, NVDAB `0xf1Ef65D880e9bcE21252ffbAcbcb5FBC2a0f5B07`, AAPLB `0x23a651EEfB67188C8dAEc683c3e820bF26D47C12`, MSFTB `0x31FAa920215E089A75df0CAd4E45d2f237b59f6C`, AMZNB `0xF3D825E904e03c59b720395Ff2641567a94aC81A`, GOOGLB `0x379557862668267c486c2EB7B0d3428314e27665`, METAB `0x1a226DA7F988B38882ba441914A50801635af4Ca`; faucet `0xC7cdfBfE828E99b9bdF14CF1aBaA49b44922c8A6` | notes.markets' stand-ins for Binance's bStocks, which exist on BNB Chain mainnet only ([BNB-CHAIN.md](BNB-CHAIN.md)) |
| Solana devnet | TSLAx mint `4SvdB6QW7USiEsgwed8VKAxhJBarKk4SzQmnyUWkLR3V`; on Base as the receipt TSLAx.sol `0xB16AbeF9Ed13eBb1048Bf5370603F49774F1cE43` | a test copy of the xStocks token ([SOLANA.md](SOLANA.md)) |

A stand-in has the real token's symbol, decimals and multiplier and no value. Some addresses repeat across chains
(the same deployer and nonce): they are different contracts.

## What has run

Underlyings are share prices from Chainlink's feeds unless said otherwise. "Called" means repaid early at a check.

### Base Sepolia

| Note | Issued | Underlying | Collateral | Sold | Outcome |
|---|---|---|---|---|---|
| 1 | 2026-12-06 | TSLA, NVDA (worst of) | TSLAx locked on Solana | 10 units: 7 on Base, 3 to Solana | Coupon 1 paid; payment 2 missed (the issuer's wallet was short), default, holders paid in the collateral |
| 2 | 2026-12-08 | TSLA | TSLAx locked on Solana | 12 units: 7 on Base, 5 to Solana | Payment 1 missed (the issuer bot was too slow, below), default, holders paid in the collateral. The Solana holder's 0.01410175 TSLAx was paid on Solana (tx `25JfjN8yzcQX8m1PsJfMuEWYU1bBnmkxQ8LZQEPyNGzSFQNSmbF5BAphBaXprZ6xj7V7JR1Ref2t9AiZ6kQ1xLcp`) |
| 3 | 2026-12-09 | TSLA | TSLAx locked on Solana | 8 units: 3 on Base, 5 to Solana | Coupon 1 paid, called at check 2 and repaid in full (1.05 per unit), collateral returned to the issuer on Solana (redemption tx `0xdf86b7ad2dfca1afd1e87f29d14fda1c23d16a3fb224e113591e672e2cea2cb4`). The Solana holder claimed 5.25 USDC and received 5.15 on Solana after the route's 0.10 fee |
| 4 | 2026-12-09 | TSLA | TSLAc pledged on Base | 3 units on Base | Called early at check 2 on 10 Dec: each unit was paid 1.05 USDC (two 0.025 coupons and the 1.00 principal), and the 0.5 TSLAc was released to the issuer. The first Base note backed by a B20 stand-in, and the first sent with the Base builder code |
| 5 | 2026-12-10 | TSLA | TSLAc pledged on Base | 3 units, all to BNB Chain | Coupon 1 paid, repaid in full at check 2 (1.05 per unit). The first note sold on another EVM chain: the holder paid 3 test USDT on BNB Chain, claimed 3.15 and received 3.05 there from the float after the 0.10 fee (tx `0x6190c77091e9707db3a3aa2312da95c424870568d5009c2af9425485aed9d71d`) |
| 6 | 2026-12-11 | TSLA | TSLAc pledged on Base | 2 units, all to Robinhood Chain | Coupon 1 paid, repaid in full at check 2 (1.05 per unit). The holder paid 2 USDG on Robinhood Chain, claimed 2.10 and received 2.00 USDG there from the float |
| 7 | 2026-12-11 | TSLA | TSLA locked on Robinhood Chain | 3 units: 1 on Base, 2 to BNB Chain | Coupon 1 paid, repaid in full at check 2 (1.025 per unit). The 0.5 TSLA was released to the issuer on Robinhood Chain. Opened to BNB Chain, bought there and claimed there through the app's screens, not scripts: the holder paid 2 test USDT and received 2.00 back from the float |
| 8 | 2026-12-11 | TSLA | TSLAB locked on BNB Chain | 1 unit on Base | Coupon 1 paid; payment 2 missed because the issuer's wallet was short (0.84 USDC against 1.025 owed, after note 7's payment), default. The holder was paid in the collateral: 0.0029551181 TSLAB delivered on BNB Chain (tx on Base `0xda686a5f074fa301b2804c4eb7c9cf6f3dd2d878364c08f91827b48c4f97ac0e`); the other 0.4970448819 went back to the issuer there |

### Robinhood Chain testnet

All in USDG, with USDG as collateral unless the row says otherwise.

| Note | Issued | Underlying | Outcome |
|---|---|---|---|
| 1 | 2026-10-26 | ETH, BTC (worst of) | Coupon 1 paid; payment 2 not funded, default, holders paid from the collateral |
| 2 | 2026-10-26 | TSLA, NVDA (worst of) | The same |
| 4 | 2026-11-22 | TSLA, NVDA, 15-minute fixing | The same |
| 5 | 2026-11-22 | TSLA, NVDA, 15-minute fixing | Coupon 1 paid, called at check 2, collateral released |
| 8 | 2026-11-23 | ETH, BTC, 15-minute fixing, 5% disruption limit | All three payments made, held to maturity, collateral released |
| 9 | 2026-12-11 | TSLA | Backed by 0.5 TSLAc locked on Base, not USDG. 5 units: 3 sold on Base, 2 on BNB Chain. Coupon 1 paid, repaid in full at check 2 (1.05 per unit); the holders were paid 3.05 USDC on Base and 2.00 test USDT on BNB Chain |
| 10 | 2026-12-11 | TSLA | Backed by 0.5 TSLAB locked on BNB Chain, not USDG. 1 unit sold on Robinhood Chain. Coupon 1 paid, repaid in full at check 2 (1.025 per unit); the TSLAB was released to the issuer on BNB Chain |

Notes 3, 6 and 7 were created and did not start. Robinhood's stock tokens have not yet been pledged in a note on this
engine: that ran on the earlier build ([CROSS-CHAIN.md](CROSS-CHAIN.md), evidence section).

### BNB Chain testnet

Notes on Binance's stock tokens, priced by Atlas and written only when CoinMarketCap agrees
([ATLAS-CMC.md](ATLAS-CMC.md)); cash as collateral.

| Note | Issued | Underlying | Cash | State |
|---|---|---|---|---|
| 3, 4, 6 | 2026-11-25, 2026-11-26 | TSLAB, NVDAB (worst of), 15-minute fixing, 5% disruption limit | nmUSD (retired) | Ended |
| 5 | 2026-11-25 | SPYB, QQQB (worst of), 15-minute fixing | nmUSD | Ended |
| 7 | 2026-11-27 | not recorded in `deployments/notes` | nmUSD | Ended |
| 8 | 2026-12-06 | TSLAB, NVDAB (worst of) | test USDT | Ended: redeemed, payments of 25 and 1,025 USDT |
| 9 | 2026-12-11 | TSLA | test USDT | Ended: backed by 0.5 TSLAc locked on Base, not cash. 4 units: 2 sold on Base, 2 on Robinhood Chain. Coupon 1 paid, repaid in full at check 2 (1.05 per unit); the holders were paid 2.00 USDC on Base and 2.00 USDG on Robinhood Chain |
| 10 | 2026-12-11 | TSLA | test USDT | Ended: backed by 0.5 TSLA locked on Robinhood Chain, not cash. 1 unit sold on BNB Chain. Coupon 1 paid, repaid in full at check 2 (1.025 per unit); the TSLA was released to the issuer on Robinhood Chain |

Notes 1 and 2 were created and did not start. The chain's public RPC no longer serves these notes' event logs, so the
payment-by-payment record of notes 3 to 7 cannot be re-read from it; the BNB Hack Bangkok submission
(https://github.com/adappterxyz/StratosNotes-BNB) holds it.

### Across chains

| What | When | Result |
|---|---|---|
| TSLAx locked on Solana, receipt minted on Base | 2026-12-03 | 5 TSLAx locked, 5 TSLAx.sol on Base 32 minutes later; 2 redeemed back to Solana in 34 minutes |
| A Base note bought from Solana | 2026-12-06, 12-08, 12-09 | Three subscriptions confirmed (3, 5 and 5 units), 47 to 73 minutes after payment; the issuer's proceeds claimed on Solana each time |
| Cash claim paid on Solana | 2026-12-09 | Note 3: 5.25 USDC owed, 5.15 received |
| Collateral paid on Solana after a default | 2026-12-08 | Note 2: 0.01410175 TSLAx |
| Collateral returned to the issuer on Solana | 2026-12-06, 12-08, 12-09 | After notes 1, 2 and 3 ended |
| A Base note bought from BNB Chain | 2026-12-10 | Note 5: 3 units for 3 test USDT (tx `0x87cb03c7c79ff8b5816b10393642097aa5735db4e56b47cd1dc19b44d1594b06`), confirmed on BNB Chain 20 minutes later; the issuer's 3 USDT of proceeds paid to it on BNB Chain (tx `0x3fa524f1c3c4ae288561129743c018f8447c507b51836a2efd721726c7843f61`) |
| Cash claim paid on BNB Chain from the float | 2026-12-10 | Note 5: 3.15 USDC taken by the route on Base, 3.05 test USDT paid on BNB Chain about 19 minutes after the claim; the float went from 50 to 46.95 USDT |

| Notes bought from another EVM chain, the five remaining pairs | 2026-12-11 | Base note 6 from Robinhood Chain; Robinhood Chain note 9 from Base and BNB Chain; BNB Chain note 9 from Base and Robinhood Chain. Units confirmed 19 to 40 minutes after payment; the issuer's proceeds paid on each buying chain |
| Cash claims paid from the floats, the five remaining pairs | 2026-12-11 | Each holder received what they were owed less the 0.10 fee (3.05, 2.00, 2.00, 2.00, 2.00), 19 to 42 minutes after claiming |
| TSLAc locked on Base, receipts pledged on Robinhood Chain and BNB Chain | 2026-12-11 | 0.5 TSLAc for each of the two note 9s (lock txs on Base `0xde920c1d7d93c4c5204366543e920e61c8e733dbbefb89b4d7dab0196e4d8ee4`, `0x5675e08840123b32e42418618660cb92673d3798e18989ff0ddfbfdf92d7e939`); receipts minted about 20 minutes later. When the notes ended the issuer bots burned the receipts and the TSLAc was released to the issuer on Base |
| Stock tokens locked on Robinhood Chain and BNB Chain, receipts pledged on the other chains | 2026-12-11 | The four remaining pairs, 0.5 each: Base note 7 (TSLA on Robinhood Chain), Base note 8 (TSLAB on BNB Chain), Robinhood Chain note 10 (TSLAB on BNB Chain), BNB Chain note 10 (TSLA on Robinhood Chain). Receipts burned and tokens released by the issuer bots when the notes ended |
| Collateral paid on another EVM chain after a default | 2026-12-11 | Base note 8: 0.0029551181 TSLAB delivered to the holder on BNB Chain |
| A note opened, bought and claimed across chains through the app | 2026-12-11 | Base note 7 from BNB Chain: issuer sponsored, lent float, opened and claimed 2.00 USDT proceeds; investor bought 2 units and claimed 2.00 USDT. Screens driven in a browser by `scripts/demo/record-evm-spoke.ts` |

## What runs on the server

| Process (pm2) | Job |
|---|---|
| `sn-rh-keeper` | Chainlink CRE: strike, checks, payments, gateway flushes and vault checks on every home chain |
| `sn-rh-issuer-robinhood-testnet`, `-base-sepolia`, `-bnb-testnet` | The demo issuer's side: funds payments as they fall due, releases receipts, sends the hub's answers |
| `sn-rh-solana-settler` | Pays out the Solana collateral vault's inbox |
| `sn-rh-solana-access` | Applies the hub's messages on Solana |
| `sn-rh-solana-faucet` | Mints test TSLAx to a wallet that asks on-chain |

## Found and fixed in live runs

- **2026-12-06, Base note 1.** After a default the hub's share of the collateral could not reach a Solana holder.
  Fixed by in-kind claims, decided at the claim ([HUB-AND-SPOKES.md](HUB-AND-SPOKES.md#payouts-in-kind-decided-at-the-claim)); a new hub went live on 2026-12-08.
- **2026-12-07.** The keeper's CRE login expired and no price was written for about 17 hours. Renewed by hand; the
  sign is `authentication required` in the keeper log ([DEPLOY.md](DEPLOY.md)).
- **2026-12-08, Base note 2.** The issuer bot took about 4.5 minutes to read one note over a public RPC, longer than
  the note's five minute funding window, so its payment arrived 51 seconds after the default. A note's events are now
  scanned from its creation block (about 20 seconds). The same scan made Subscribe hang in the app; fixed with it.
- **2026-12-09.** A restarted bot failed every pass because the public Base Sepolia RPC had pruned logs older than
  block 56,000,000. Log scans now skip what the RPC no longer has.
- **2026-12-09.** Transactions on Base carry notes.markets' builder code (ERC-8021); earlier ones do not.

## Not done

- No audit. No mainnet. No external users: every wallet in the runs above is a notes.markets test wallet.
- Chainlink CRE runs in the simulator, not on a DON; its reports cannot carry the Base builder code.
- The screens for buying from another EVM chain and for opening a note to one (note page, portfolio) are built
  and were run against the live contracts from a local build. A claim of a token (the stock of a physical
  delivery, collateral after a default) is built on those screens and has not been run against a live note yet.
- The floats are not rebalanced automatically. `scripts/floats.ts bot` (pm2 `sn-rh-floats`) reports their balances
  and pays what a float owed once it can; topping a float up stays a manual step, so a claim larger than the float
  waits as a debt until then.
- No Solana collateral for Robinhood Chain or BNB Chain notes, and their notes bought from Solana are not paid on
  Solana (above).
- Cancelling a cross-chain subscription the note's chain has not answered for an hour is deployed since 2026-12-14
  (new hubs and desks on the three EVM chains, the upgraded Solana program). The refund is the hub's answer to the
  cancel, so it still needs the note's chain to answer. Notes sponsored at the earlier hubs stay there without it;
  positions bought from Solana through the earlier Base hub (notes 1 to 3, all notes.markets test wallets, nothing
  owed) can no longer claim from Solana.
- The new hubs and desks have run one pair live: a Base wallet bought 1 unit of BNB Chain note 11 on 2026-12-14
  (confirmed in about 20 minutes). The other five pairs and a refund after a cancel have not run on them.
- A claim smaller than the route's 0.10 USDC fee pays nothing; claims add up, so a holder can wait.
