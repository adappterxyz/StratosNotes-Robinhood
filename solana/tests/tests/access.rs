//! notes_access (investing in a note from Solana) against a stand-in for the CCIP router and off-ramp
//! (mock_ccip), in litesvm. Build the programs first: `cargo build-sbf` in solana/.

use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::associated_token::{
    get_associated_token_address_with_program_id, spl_associated_token_account,
};
use anchor_spl::token_2022::spl_token_2022::{
    self,
    extension::StateWithExtensions,
    state::Account as TokenAccountState,
};
use litesvm::{types::TransactionResult, LiteSVM};
use notes_access::{
    Inbox, Note, Position, State, Sub, KIND_CLAIM, KIND_CONFIRMED, KIND_OPEN, KIND_PROCEEDS, KIND_SUBSCRIBED,
    SUB_CONFIRMED, SUB_PENDING, SUB_REFUNDED,
};
use solana_sdk::{
    clock::Clock,
    instruction::{AccountMeta, Instruction},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_instruction, system_program,
    transaction::Transaction,
};

const HOME: u64 = 10344971235874465080; // Base Sepolia
const OTHER: u64 = 2032988798112970440;
const FEE: u64 = mock_ccip::FEE_LAMPORTS;
const SOL: u64 = 1_000_000_000;
const USDC: u64 = 1_000_000;
const MAX_FEE: u64 = 50_000_000;
const PRICE: u64 = 1_000 * USDC;
const NOW: i64 = 1_800_000_000;

fn gateway() -> [u8; 32] {
    let mut g = [0u8; 32];
    g[12..].copy_from_slice(&[0x5D; 20]);
    g
}

/// The gateway of the second home chain.
fn other_gateway() -> [u8; 32] {
    let mut g = [0u8; 32];
    g[12..].copy_from_slice(&[0x7A; 20]);
    g
}

fn pid() -> [u8; 32] {
    let mut p = [0u8; 32];
    p[31] = 42;
    p
}

fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}

fn word(n: u64) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[24..].copy_from_slice(&n.to_be_bytes());
    w
}

struct Env {
    svm: LiteSVM,
    owner: Keypair,
    user: Keypair,
    token_program: Pubkey,
    mint: Pubkey,
    state: Pubkey,
    inbox: Pubkey,
    vault: Pubkey,
    vault_token: Pubkey,
    sender: Pubkey,
    outbox: Pubkey,
    delivered: u8,
    /// The home chain the helpers below act for.
    home: u64,
}

impl Env {
    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionResult {
        self.svm.expire_blockhash();
        let tx = Transaction::new_signed_with_payer(ixs, Some(&signers[0].pubkey()), signers, self.svm.latest_blockhash());
        self.svm.send_transaction(tx)
    }

    fn ok(&mut self, ixs: &[Instruction], signers: &[&Keypair]) {
        if let Err(e) = self.send(ixs, signers) {
            panic!("transaction failed: {:?}\n{}", e.err, e.meta.logs.join("\n"));
        }
    }

    fn fails(&mut self, ixs: &[Instruction], signers: &[&Keypair], what: &str) {
        match self.send(ixs, signers) {
            Ok(_) => panic!("expected failure: {what}"),
            Err(e) => {
                let logs = e.meta.logs.join("\n");
                assert!(logs.contains(what), "expected {what}, got {:?}\n{logs}", e.err);
            }
        }
    }

    fn account<T: AccountDeserialize>(&self, key: &Pubkey) -> T {
        let a = self.svm.get_account(key).expect("account exists");
        T::try_deserialize(&mut &a.data[..]).unwrap()
    }

    fn tokens_of(&self, wallet: &Pubkey) -> u64 {
        let ata = get_associated_token_address_with_program_id(wallet, &self.mint, &self.token_program);
        match self.svm.get_account(&ata) {
            Some(a) if !a.data.is_empty() => StateWithExtensions::<TokenAccountState>::unpack(&a.data).unwrap().base.amount,
            _ => 0,
        }
    }

    fn lamports(&self, key: &Pubkey) -> u64 {
        self.svm.get_balance(key).unwrap_or(0)
    }

    fn set_time(&mut self, t: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = t;
        self.svm.set_sysvar(&c);
    }

    fn fund(&mut self, wallet: &Pubkey, amount: u64) {
        let ata = get_associated_token_address_with_program_id(wallet, &self.mint, &self.token_program);
        let owner = self.owner.pubkey();
        let o = self.owner.insecure_clone();
        self.ok(
            &[
                spl_associated_token_account::instruction::create_associated_token_account_idempotent(
                    &owner,
                    wallet,
                    &self.mint,
                    &self.token_program,
                ),
                spl_token_2022::instruction::mint_to(&self.token_program, &self.mint, &ata, &owner, &[], amount).unwrap(),
            ],
            &[&o],
        );
    }

    /// The home's part of an address: nothing for the first home.
    fn tag(&self) -> Vec<u8> {
        notes_access::home_tag(HOME, self.home)
    }

    fn home_record(&self) -> Pubkey {
        pda(&[notes_access::HOME_SEED, &self.home.to_le_bytes()], &notes_access::ID)
    }

    fn inbox_of(&self) -> Pubkey {
        pda(&[notes_access::INBOX_SEED, &self.tag()], &notes_access::ID)
    }

    fn note(&self) -> Pubkey {
        pda(&[notes_access::NOTE_SEED, &self.tag(), &pid()], &notes_access::ID)
    }

    fn set_gateway_ix(&self, authority: &Pubkey, gateway: [u8; 32]) -> Instruction {
        Instruction {
            program_id: notes_access::ID,
            accounts: notes_access::accounts::SetGateway {
                state: self.state,
                home: self.home_record(),
                inbox: self.inbox_of(),
                authority: *authority,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: notes_access::instruction::SetGateway { selector: self.home, gateway, extra_args: vec![1, 2, 3] }.data(),
        }
    }

    fn sub(&self, nonce: u64) -> Pubkey {
        pda(&[notes_access::SUB_SEED, &nonce.to_le_bytes()], &notes_access::ID)
    }

    fn position(&self, holder: &Pubkey) -> Pubkey {
        pda(&[notes_access::POSITION_SEED, &self.tag(), &pid(), holder.as_ref()], &notes_access::ID)
    }

    fn attestation(&self, wallet: &Pubkey) -> Pubkey {
        pda(&[notes_access::ATTEST_SEED, wallet.as_ref()], &notes_access::ID)
    }

    /// The router's ccip_send accounts (the mock's: outbox, sender, system program).
    fn router_accounts(&self, accounts: &mut Vec<AccountMeta>, with_sender: bool) {
        accounts.push(AccountMeta::new(self.outbox, false));
        if with_sender {
            accounts.push(AccountMeta::new(self.sender, false));
        }
        accounts.push(AccountMeta::new_readonly(system_program::ID, false));
    }

    fn subscribe_ix(&self, user: &Pubkey, units: u64, max_fee: u64, attested: bool, with_sender: bool) -> Instruction {
        let state: State = self.account(&self.state);
        let mut accounts = notes_access::accounts::Subscribe {
            state: self.state,
            home: self.home_record(),
            note: self.note(),
            sub: self.sub(state.nonce + 1),
            attestation: attested.then(|| self.attestation(user)),
            mint: self.mint,
            user_token: get_associated_token_address_with_program_id(user, &self.mint, &self.token_program),
            vault_token: self.vault_token,
            vault: self.vault,
            ccip_sender: self.sender,
            user: *user,
            router: mock_ccip::ID,
            token_program: self.token_program,
            system_program: system_program::ID,
        }
        .to_account_metas(None);
        self.router_accounts(&mut accounts, with_sender);
        Instruction {
            program_id: notes_access::ID,
            accounts,
            data: notes_access::instruction::Subscribe { selector: self.home, pid: pid(), units, max_fee }.data(),
        }
    }

    fn claim_ix(&self, user: &Pubkey, asset: u8, home: [u8; 20]) -> Instruction {
        let mut accounts = notes_access::accounts::Claim {
            state: self.state,
            home: self.home_record(),
            position: self.position(user),
            ccip_sender: self.sender,
            user: *user,
            router: mock_ccip::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None);
        self.router_accounts(&mut accounts, true);
        Instruction {
            program_id: notes_access::ID,
            accounts,
            data: notes_access::instruction::Claim {
                selector: self.home,
                pid: pid(),
                asset,
                home_address: home,
                max_fee: MAX_FEE,
            }
            .data(),
        }
    }

    fn cancel_ix(&self, sub: &Pubkey, payer: &Pubkey) -> Instruction {
        let mut accounts = notes_access::accounts::Cancel {
            state: self.state,
            sub: *sub,
            home: self.home_record(),
            ccip_sender: self.sender,
            user: *payer,
            router: mock_ccip::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None);
        self.router_accounts(&mut accounts, true);
        Instruction {
            program_id: notes_access::ID,
            accounts,
            data: notes_access::instruction::Cancel { max_fee: MAX_FEE }.data(),
        }
    }

    /// Deliver a message to the program as the off-ramp for `source` would.
    fn execute_ix(&mut self, source: u64, sender: Vec<u8>, data: Vec<u8>) -> Instruction {
        self.delivered += 1;
        let mut accounts = mock_ccip::accounts::Execute {
            receiver: notes_access::ID,
            signer: pda(&[mock_ccip::EXTERNAL_EXECUTION_CONFIG_SEED, notes_access::ID.as_ref()], &mock_ccip::ID),
            this_program: mock_ccip::ID,
            allowed_offramp: pda(
                &[mock_ccip::ALLOWED_OFFRAMP_SEED, &source.to_le_bytes(), mock_ccip::ID.as_ref()],
                &mock_ccip::ID,
            ),
        }
        .to_account_metas(None);
        accounts.push(AccountMeta::new_readonly(self.state, false));
        accounts.push(AccountMeta::new_readonly(
            pda(&[notes_access::HOME_SEED, &source.to_le_bytes()], &notes_access::ID),
            false,
        ));
        accounts.push(AccountMeta::new(
            pda(&[notes_access::INBOX_SEED, &notes_access::home_tag(HOME, source)], &notes_access::ID),
            false,
        ));
        Instruction {
            program_id: mock_ccip::ID,
            accounts,
            data: mock_ccip::instruction::Execute {
                message: mock_ccip::Any2SvmMessage {
                    message_id: [self.delivered; 32],
                    source_chain_selector: source,
                    sender,
                    data,
                    token_amounts: vec![],
                },
                writable_bitmap: 4,
            }
            .data(),
        }
    }

    /// The hub's message arrives from the home's gateway.
    fn deliver(&mut self, data: Vec<u8>) {
        let from = if self.home == HOME { gateway() } else { other_gateway() };
        let ix = self.execute_ix(self.home, from.to_vec(), data);
        let u = self.user.insecure_clone();
        self.ok(&[ix], &[&u]);
    }

    fn apply_open_ix(&self, index: u8, payer: &Pubkey) -> Instruction {
        Instruction {
            program_id: notes_access::ID,
            accounts: notes_access::accounts::ApplyOpen {
                state: self.state,
                inbox: self.inbox_of(),
                note: self.note(),
                payer: *payer,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: notes_access::instruction::ApplyOpen { index, selector: self.home, pid: pid() }.data(),
        }
    }

    fn apply_confirmed_ix(&self, index: u8, sub: &Pubkey, holder: &Pubkey, payer: &Pubkey) -> Instruction {
        Instruction {
            program_id: notes_access::ID,
            accounts: notes_access::accounts::ApplyConfirmed {
                state: self.state,
                sub: *sub,
                inbox: self.inbox_of(),
                note: self.note(),
                position: self.position(holder),
                holder: *holder,
                holder_token: get_associated_token_address_with_program_id(holder, &self.mint, &self.token_program),
                mint: self.mint,
                vault: self.vault,
                vault_token: self.vault_token,
                payer: *payer,
                token_program: self.token_program,
                associated_token_program: spl_associated_token_account::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: notes_access::instruction::ApplyConfirmed { index }.data(),
        }
    }

    fn apply_proceeds_ix(&self, index: u8, recipient: &Pubkey, payer: &Pubkey) -> Instruction {
        Instruction {
            program_id: notes_access::ID,
            accounts: notes_access::accounts::ApplyProceeds {
                state: self.state,
                inbox: self.inbox_of(),
                note: self.note(),
                recipient: *recipient,
                recipient_token: get_associated_token_address_with_program_id(recipient, &self.mint, &self.token_program),
                mint: self.mint,
                vault: self.vault,
                vault_token: self.vault_token,
                payer: *payer,
                token_program: self.token_program,
                associated_token_program: spl_associated_token_account::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: notes_access::instruction::ApplyProceeds { index, selector: self.home }.data(),
        }
    }

    fn set_home_ix(&self, authority: &Pubkey, verifier: Pubkey) -> Instruction {
        Instruction {
            program_id: notes_access::ID,
            accounts: notes_access::accounts::OwnerOnly { state: self.state, authority: *authority }.to_account_metas(None),
            data: notes_access::instruction::SetHome {
                router: mock_ccip::ID,
                home_selector: HOME,
                home_gateway: gateway(),
                extra_args: vec![1, 2, 3],
                verifier,
            }
            .data(),
        }
    }

    fn attest_ix(&self, verifier: &Pubkey, wallet: &Pubkey, allowed: bool) -> Instruction {
        Instruction {
            program_id: notes_access::ID,
            accounts: notes_access::accounts::AttestWallet {
                state: self.state,
                attestation: self.attestation(wallet),
                verifier: *verifier,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: notes_access::instruction::Attest { wallet: *wallet, allowed }.data(),
        }
    }
}

fn open(price: u64, cap: u64, closes_at: i64, n: u8) -> Vec<u8> {
    notes_access::encode_message(KIND_OPEN, &[n; 32], &[0; 32], &pid(), price, cap, &word(closes_at as u64))
}

fn confirmed(id: &[u8; 32], holder: &Pubkey, units: u64) -> Vec<u8> {
    notes_access::encode_message(KIND_CONFIRMED, id, &holder.to_bytes(), &pid(), units, 0, &[0; 32])
}

fn proceeds(n: u8, to: &Pubkey, amount: u64) -> Vec<u8> {
    notes_access::encode_message(KIND_PROCEEDS, &[n; 32], &to.to_bytes(), &pid(), amount, 0, &[0; 32])
}

/// USDC (the legacy token program, 6 decimals), the program initialized with no verifier, the user with 100,000.
fn setup() -> Env {
    let mut svm = LiteSVM::new();
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../target/deploy");
    svm.add_program_from_file(notes_access::ID, format!("{dir}/notes_access.so")).expect("run cargo build-sbf first");
    svm.add_program_from_file(mock_ccip::ID, format!("{dir}/mock_ccip.so")).expect("run cargo build-sbf first");
    let owner = Keypair::new();
    let user = Keypair::new();
    svm.airdrop(&owner.pubkey(), 100 * SOL).unwrap();
    svm.airdrop(&user.pubkey(), 100 * SOL).unwrap();
    let token_program = anchor_spl::token::ID;
    let mint = Keypair::new();
    let vault = pda(&[notes_access::VAULT_SEED], &notes_access::ID);
    let mut env = Env {
        svm,
        state: pda(&[notes_access::STATE_SEED], &notes_access::ID),
        inbox: pda(&[notes_access::INBOX_SEED], &notes_access::ID),
        vault,
        vault_token: get_associated_token_address_with_program_id(&vault, &mint.pubkey(), &token_program),
        sender: pda(&[notes_access::CCIP_SENDER_SEED], &notes_access::ID),
        outbox: pda(&[mock_ccip::OUTBOX_SEED], &mock_ccip::ID),
        owner,
        user,
        token_program,
        mint: mint.pubkey(),
        delivered: 0,
        home: HOME,
    };
    env.set_time(NOW);
    let o = env.owner.insecure_clone();
    let rent = env.svm.minimum_balance_for_rent_exemption(82);
    env.ok(
        &[
            system_instruction::create_account(&o.pubkey(), &mint.pubkey(), rent, 82, &token_program),
            spl_token_2022::instruction::initialize_mint2(&token_program, &mint.pubkey(), &o.pubkey(), None, 6).unwrap(),
        ],
        &[&o, &mint],
    );
    let init = Instruction {
        program_id: notes_access::ID,
        accounts: notes_access::accounts::Initialize {
            state: env.state,
            inbox: env.inbox,
            ccip_sender: env.sender,
            vault: env.vault,
            mint: env.mint,
            vault_token: env.vault_token,
            authority: o.pubkey(),
            token_program,
            associated_token_program: spl_associated_token_account::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: notes_access::instruction::Initialize {
            router: mock_ccip::ID,
            home_selector: HOME,
            home_gateway: gateway(),
            extra_args: vec![1, 2, 3],
            verifier: Pubkey::default(),
        }
        .data(),
    };
    let outbox = Instruction {
        program_id: mock_ccip::ID,
        accounts: mock_ccip::accounts::InitOutbox { outbox: env.outbox, payer: o.pubkey(), system_program: system_program::ID }
            .to_account_metas(None),
        data: mock_ccip::instruction::InitOutbox {}.data(),
    };
    let mut ixs = vec![init, outbox];
    for source in [HOME, OTHER] {
        ixs.push(Instruction {
            program_id: mock_ccip::ID,
            accounts: mock_ccip::accounts::AllowOfframp {
                allowed_offramp: pda(
                    &[mock_ccip::ALLOWED_OFFRAMP_SEED, &source.to_le_bytes(), mock_ccip::ID.as_ref()],
                    &mock_ccip::ID,
                ),
                payer: o.pubkey(),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: mock_ccip::instruction::AllowOfframp { _source_chain_selector: source }.data(),
        });
    }
    // The first home's record: its inbox and its notes keep the addresses of a program with one home.
    ixs.push(env.set_gateway_ix(&o.pubkey(), gateway()));
    env.ok(&ixs, &[&o]);
    assert_eq!(env.inbox_of(), env.inbox);
    let u = env.user.pubkey();
    env.fund(&u, 100_000 * USDC);
    env
}

/// The note is offered here: 100 units at 1,000 USDC, for an hour.
fn opened() -> Env {
    let mut env = setup();
    env.deliver(open(PRICE, 100, NOW + 3600, 1));
    let u = env.user.insecure_clone();
    let ix = env.apply_open_ix(0, &u.pubkey());
    env.ok(&[ix], &[&u]);
    env
}

#[test]
fn subscribe_confirm_proceeds_and_claim() {
    let mut env = opened();
    let u = env.user.insecure_clone();
    let note: Note = env.account(&env.note());
    assert_eq!((note.price, note.cap, note.closes_at), (PRICE, 100, NOW + 3600));

    let floor = env.lamports(&env.sender);
    let before = env.lamports(&u.pubkey());
    let ix = env.subscribe_ix(&u.pubkey(), 60, MAX_FEE, false, true);
    env.ok(&[ix], &[&u]);
    assert_eq!(env.tokens_of(&env.vault), 60 * PRICE);
    assert_eq!(env.tokens_of(&u.pubkey()), 40_000 * USDC);
    assert_eq!(env.lamports(&env.sender), floor);
    let spent = before - env.lamports(&u.pubkey());
    assert!(spent >= FEE && spent < FEE + 5_000_000, "spent {spent}");

    // The message: SUBSCRIBED to the home gateway, from the program's sender address, in the hub's bytes.
    let out: mock_ccip::Outbox = env.account(&env.outbox);
    assert_eq!(out.dest_chain_selector, HOME);
    assert_eq!(out.sender, env.sender);
    assert_eq!(out.receiver, gateway().to_vec());
    let m = notes_access::decode_message(&out.data).unwrap();
    assert_eq!((m.kind, m.account, m.pid, m.amount), (KIND_SUBSCRIBED, u.pubkey().to_bytes(), pid(), 60));
    assert_eq!(m.id, notes_access::make_id(b"sub", 1));
    let sub: Sub = env.account(&env.sub(1));
    assert_eq!((sub.id, sub.units, sub.cash, sub.status), (m.id, 60, 60 * PRICE, SUB_PENDING));
    let note: Note = env.account(&env.note());
    assert_eq!((note.pending, note.sold, note.proceeds), (60, 0, 0));

    // Nothing is the sponsor's before the hub confirms.
    let treasury = Keypair::new().pubkey();
    env.deliver(proceeds(7, &treasury, 60 * PRICE));
    let ix = env.apply_proceeds_ix(1, &treasury, &u.pubkey());
    env.fails(&[ix], &[&u], "AboveProceeds");

    // The hub confirms: anyone applies it.
    let o = env.owner.insecure_clone();
    env.deliver(confirmed(&m.id, &u.pubkey(), 60));
    let ix = env.apply_confirmed_ix(2, &env.sub(1), &u.pubkey(), &o.pubkey());
    env.ok(&[ix], &[&o]);
    let pos: Position = env.account(&env.position(&u.pubkey()));
    assert_eq!((pos.units, pos.holder, pos.pid), (60, u.pubkey(), pid()));
    let sub: Sub = env.account(&env.sub(1));
    assert_eq!(sub.status, SUB_CONFIRMED);
    let note: Note = env.account(&env.note());
    assert_eq!((note.pending, note.sold, note.proceeds), (0, 60, 60 * PRICE));
    let ix = env.apply_confirmed_ix(2, &env.sub(1), &u.pubkey(), &o.pubkey());
    env.fails(&[ix], &[&o], "NotInInbox");

    // Claim investment: now the proceeds can be paid, to the recipient the message names only.
    let ix = env.apply_proceeds_ix(1, &u.pubkey(), &u.pubkey());
    env.fails(&[ix], &[&u], "WrongAccount");
    let ix = env.apply_proceeds_ix(1, &treasury, &u.pubkey());
    env.ok(&[ix], &[&u]);
    assert_eq!(env.tokens_of(&treasury), 60 * PRICE);
    assert_eq!(env.tokens_of(&env.vault), 0);
    let note: Note = env.account(&env.note());
    assert_eq!(note.proceeds, 0);

    // Claim a payment: on Solana (no home address), then to a home address.
    let ix = env.claim_ix(&u.pubkey(), 1, [0; 20]);
    env.ok(&[ix], &[&u]);
    let out: mock_ccip::Outbox = env.account(&env.outbox);
    let c = notes_access::decode_message(&out.data).unwrap();
    assert_eq!((c.kind, c.account, c.pid, c.amount, c.a, c.b), (KIND_CLAIM, u.pubkey().to_bytes(), pid(), 0, 1, [0; 32]));
    assert_eq!(c.id, notes_access::make_id(b"claim", 2));
    let ix = env.claim_ix(&u.pubkey(), 2, [0xAB; 20]);
    env.ok(&[ix], &[&u]);
    let out: mock_ccip::Outbox = env.account(&env.outbox);
    let c = notes_access::decode_message(&out.data).unwrap();
    let mut home = [0u8; 32];
    home[12..].copy_from_slice(&[0xAB; 20]);
    assert_eq!((c.a, c.b), (2, home));
    assert_eq!(c.id, notes_access::make_id(b"claim", 3));
    let state: State = env.account(&env.state);
    assert_eq!(state.nonce, 3);

    // A wallet with no units has nothing to claim.
    let ix = env.claim_ix(&o.pubkey(), 1, [0; 20]);
    assert!(env.send(&[ix], &[&o]).is_err());
}

#[test]
fn a_refused_subscription_is_refunded() {
    let mut env = opened();
    let u = env.user.insecure_clone();
    let o = env.owner.insecure_clone();
    let ix = env.subscribe_ix(&u.pubkey(), 30, MAX_FEE, false, true);
    env.ok(&[ix], &[&u]);
    let ix = env.subscribe_ix(&u.pubkey(), 10, MAX_FEE, false, true);
    env.ok(&[ix], &[&u]);
    assert_eq!(env.tokens_of(&u.pubkey()), 60_000 * USDC);

    // The first is refused at home (zero units), the second confirmed.
    env.deliver(confirmed(&notes_access::make_id(b"sub", 1), &u.pubkey(), 0));
    env.deliver(confirmed(&notes_access::make_id(b"sub", 2), &u.pubkey(), 10));
    // An answer applies to its own subscription only.
    let ix = env.apply_confirmed_ix(1, &env.sub(2), &u.pubkey(), &o.pubkey());
    env.fails(&[ix], &[&o], "WrongAccount");
    let ix = env.apply_confirmed_ix(1, &env.sub(1), &u.pubkey(), &o.pubkey());
    env.ok(&[ix], &[&o]);
    assert_eq!(env.tokens_of(&u.pubkey()), 90_000 * USDC, "refunded in full");
    let sub: Sub = env.account(&env.sub(1));
    assert_eq!(sub.status, SUB_REFUNDED);
    let pos: Position = env.account(&env.position(&u.pubkey()));
    assert_eq!(pos.units, 0);
    let ix = env.apply_confirmed_ix(2, &env.sub(2), &u.pubkey(), &o.pubkey());
    env.ok(&[ix], &[&o]);
    let pos: Position = env.account(&env.position(&u.pubkey()));
    assert_eq!(pos.units, 10);
    let note: Note = env.account(&env.note());
    assert_eq!((note.pending, note.sold, note.proceeds), (0, 10, 10 * PRICE));
    assert_eq!(env.tokens_of(&env.vault), 10 * PRICE);

    // The sponsor cannot be paid more than was confirmed.
    let treasury = Keypair::new().pubkey();
    env.deliver(proceeds(8, &treasury, 10 * PRICE + 1));
    let ix = env.apply_proceeds_ix(3, &treasury, &u.pubkey());
    env.fails(&[ix], &[&u], "AboveProceeds");
}

#[test]
fn subscribe_refusals() {
    let mut env = setup();
    let u = env.user.insecure_clone();
    let o = env.owner.insecure_clone();
    // Not offered here yet: there is no note account.
    let ix = env.subscribe_ix(&u.pubkey(), 1, MAX_FEE, false, true);
    assert!(env.send(&[ix], &[&u]).is_err());

    env.deliver(open(PRICE, 100, NOW + 3600, 1));
    let ix = env.apply_open_ix(0, &u.pubkey());
    env.ok(&[ix], &[&u]);
    let ix = env.subscribe_ix(&u.pubkey(), 0, MAX_FEE, false, true);
    env.fails(&[ix], &[&u], "BadInputs");
    let ix = env.subscribe_ix(&u.pubkey(), 101, MAX_FEE, false, true);
    env.fails(&[ix], &[&u], "OverCap");
    let ix = env.subscribe_ix(&u.pubkey(), 1, FEE - 1, false, true);
    env.fails(&[ix], &[&u], "FeeAboveMax");
    let ix = env.subscribe_ix(&u.pubkey(), 1, MAX_FEE, false, false);
    env.fails(&[ix], &[&u], "SenderMissing");

    // Units awaiting an answer count against the cap.
    let ix = env.subscribe_ix(&u.pubkey(), 70, MAX_FEE, false, true);
    env.ok(&[ix], &[&u]);
    let ix = env.subscribe_ix(&u.pubkey(), 31, MAX_FEE, false, true);
    env.fails(&[ix], &[&u], "OverCap");

    // Paused.
    let pause = |paused: bool, env: &Env| Instruction {
        program_id: notes_access::ID,
        accounts: notes_access::accounts::OwnerOnly { state: env.state, authority: o.pubkey() }.to_account_metas(None),
        data: notes_access::instruction::SetPaused { paused }.data(),
    };
    let ix = pause(true, &env);
    env.ok(&[ix], &[&o]);
    let ix = env.subscribe_ix(&u.pubkey(), 1, MAX_FEE, false, true);
    env.fails(&[ix], &[&u], "Paused");
    let ix = pause(false, &env);
    env.ok(&[ix], &[&o]);

    // A verifier is set: only attested wallets subscribe.
    let verifier = Keypair::new();
    env.svm.airdrop(&verifier.pubkey(), SOL).unwrap();
    let ix = env.set_home_ix(&u.pubkey(), verifier.pubkey());
    env.fails(&[ix], &[&u], "OnlyOwner");
    let ix = env.set_home_ix(&o.pubkey(), verifier.pubkey());
    env.ok(&[ix], &[&o]);
    let ix = env.subscribe_ix(&u.pubkey(), 1, MAX_FEE, false, true);
    env.fails(&[ix], &[&u], "NotVerified");
    let ix = env.attest_ix(&o.pubkey(), &u.pubkey(), true);
    env.fails(&[ix], &[&o], "OnlyVerifier");
    let ix = env.attest_ix(&verifier.pubkey(), &u.pubkey(), true);
    env.ok(&[ix], &[&verifier]);
    let ix = env.subscribe_ix(&u.pubkey(), 1, MAX_FEE, true, true);
    env.ok(&[ix], &[&u]);
    let ix = env.attest_ix(&verifier.pubkey(), &u.pubkey(), false);
    env.ok(&[ix], &[&verifier]);
    let ix = env.subscribe_ix(&u.pubkey(), 1, MAX_FEE, true, true);
    env.fails(&[ix], &[&u], "NotVerified");
    let ix = env.attest_ix(&verifier.pubkey(), &u.pubkey(), true);
    env.ok(&[ix], &[&verifier]);

    // The book here has closed.
    env.set_time(NOW + 3601);
    let ix = env.subscribe_ix(&u.pubkey(), 1, MAX_FEE, true, true);
    env.fails(&[ix], &[&u], "NotOpen");

    // New terms from the hub: a later close and a larger cap; the price stays once units were taken at it.
    env.deliver(open(PRICE * 2, 200, NOW + 7200, 2));
    let ix = env.apply_open_ix(1, &u.pubkey());
    env.ok(&[ix], &[&u]);
    let note: Note = env.account(&env.note());
    assert_eq!((note.price, note.cap, note.closes_at), (PRICE, 200, NOW + 7200));
    let ix = env.subscribe_ix(&u.pubkey(), 1, MAX_FEE, true, true);
    env.ok(&[ix], &[&u]);
}

#[test]
fn only_hub_messages_from_the_home_gateway() {
    let mut env = setup();
    let u = env.user.insecure_clone();
    let msg = open(PRICE, 100, NOW + 3600, 1);

    // Another chain's off-ramp, another sender, a kind a spoke does not receive, a malformed message.
    let ix = env.execute_ix(OTHER, gateway().to_vec(), msg.clone());
    assert!(env.send(&[ix], &[&u]).is_err(), "a chain that is not a home");
    let ix = env.execute_ix(HOME, vec![0x11; 20], msg.clone());
    env.fails(&[ix], &[&u], "UnknownSender");
    let sub = notes_access::encode_message(KIND_SUBSCRIBED, &[1; 32], &[2; 32], &pid(), 1, 0, &[0; 32]);
    let ix = env.execute_ix(HOME, gateway().to_vec(), sub);
    env.fails(&[ix], &[&u], "WrongKind");
    let ix = env.execute_ix(HOME, gateway().to_vec(), msg[..160].to_vec());
    env.fails(&[ix], &[&u], "BadMessage");
    // Calling ccip_receive directly, without the off-ramp's signature.
    let direct = Instruction {
        program_id: notes_access::ID,
        accounts: vec![
            AccountMeta::new_readonly(u.pubkey(), true),
            AccountMeta::new_readonly(mock_ccip::ID, false),
            AccountMeta::new_readonly(
                pda(&[mock_ccip::ALLOWED_OFFRAMP_SEED, &HOME.to_le_bytes(), mock_ccip::ID.as_ref()], &mock_ccip::ID),
                false,
            ),
            AccountMeta::new_readonly(env.state, false),
            AccountMeta::new_readonly(env.home_record(), false),
            AccountMeta::new(env.inbox, false),
        ],
        data: notes_access::instruction::CcipReceive {
            message: notes_access::Any2SvmMessage {
                message_id: [9; 32],
                source_chain_selector: HOME,
                sender: gateway().to_vec(),
                data: msg.clone(),
                token_amounts: vec![],
            },
        }
        .data(),
    };
    assert!(env.send(&[direct], &[&u]).is_err());

    // The gateway's 20-byte form is accepted; a replay is recorded once.
    let ix = env.execute_ix(HOME, vec![0x5D; 20], msg.clone());
    env.ok(&[ix], &[&u]);
    env.deliver(msg);
    let inbox: Inbox = env.account(&env.inbox);
    assert_eq!((inbox.entries.len(), inbox.received), (1, 1));

    // An OPEN applies once, to its own note.
    let mut other = pid();
    other[30] = 1;
    let wrong = Instruction {
        program_id: notes_access::ID,
        accounts: notes_access::accounts::ApplyOpen {
            state: env.state,
            inbox: env.inbox,
            note: pda(&[notes_access::NOTE_SEED, &other], &notes_access::ID),
            payer: u.pubkey(),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: notes_access::instruction::ApplyOpen { index: 0, selector: HOME, pid: other }.data(),
    };
    env.fails(&[wrong], &[&u], "WrongAccount");
    let ix = env.apply_open_ix(0, &u.pubkey());
    env.ok(&[ix], &[&u]);
    let ix = env.apply_open_ix(0, &u.pubkey());
    env.fails(&[ix], &[&u], "NotInInbox");
}

#[test]
fn a_full_inbox_reuses_applied_slots() {
    let mut env = opened();
    let u = env.user.insecure_clone();
    for n in 2..=32u8 {
        env.deliver(open(PRICE, 100 + n as u64, NOW + 3600, n));
    }
    // Full, with one applied slot (0, in `opened`): the next message takes it.
    env.deliver(open(PRICE, 500, NOW + 3600, 33));
    let inbox: Inbox = env.account(&env.inbox);
    assert_eq!(inbox.entries.len(), 32);
    assert_eq!(inbox.entries[0].id, [33; 32]);
    assert!(!inbox.entries[0].done);
    // No applied slot left: the message is refused and stays executable, until one is applied.
    let ix = env.execute_ix(HOME, gateway().to_vec(), open(PRICE, 600, NOW + 3600, 34));
    env.fails(&[ix], &[&u], "InboxFull");
    let ix = env.apply_open_ix(5, &u.pubkey());
    env.ok(&[ix], &[&u]);
    env.deliver(open(PRICE, 600, NOW + 3600, 34));
    let inbox: Inbox = env.account(&env.inbox);
    assert_eq!(inbox.entries[5].id, [34; 32]);
    let ix = env.apply_open_ix(0, &u.pubkey());
    env.ok(&[ix], &[&u]);
    let note: Note = env.account(&env.note());
    assert_eq!(note.cap, 500);
}

#[test]
fn an_unanswered_subscription_can_ask_the_hub_to_cancel() {
    let mut env = opened();
    let u = env.user.insecure_clone();
    let o = env.owner.insecure_clone();
    let ix = env.subscribe_ix(&u.pubkey(), 30, MAX_FEE, false, true);
    env.ok(&[ix], &[&u]);
    let sub: Sub = env.account(&env.sub(1));
    assert_eq!((sub.status, sub.asked_at), (SUB_PENDING, NOW));

    // Not before the answer has had its time; then anyone may ask, and again only after another wait.
    let ix = env.cancel_ix(&env.sub(1), &o.pubkey());
    env.fails(&[ix], &[&o], "TooEarly");
    env.set_time(NOW + notes_access::CANCEL_AFTER);
    let ix = env.cancel_ix(&env.sub(1), &o.pubkey());
    env.ok(&[ix], &[&o]);
    let out: mock_ccip::Outbox = env.account(&env.outbox);
    let m = notes_access::decode_message(&out.data).unwrap();
    assert_eq!(m.kind, notes_access::KIND_CANCEL);
    assert_eq!(m.id, notes_access::make_id(b"sub", 1));
    assert_eq!(m.account, u.pubkey().to_bytes());
    assert_eq!(m.pid, pid());
    assert_eq!(m.amount, 30);
    let ix = env.cancel_ix(&env.sub(1), &u.pubkey());
    env.fails(&[ix], &[&u], "TooEarly");

    // The hub's answer (zero units) refunds the wallet; after it there is nothing left to cancel.
    env.deliver(confirmed(&notes_access::make_id(b"sub", 1), &u.pubkey(), 0));
    let ix = env.apply_confirmed_ix(1, &env.sub(1), &u.pubkey(), &o.pubkey());
    env.ok(&[ix], &[&o]);
    assert_eq!(env.tokens_of(&u.pubkey()), 100_000 * USDC, "refunded in full");
    env.set_time(NOW + 3 * notes_access::CANCEL_AFTER);
    let ix = env.cancel_ix(&env.sub(1), &u.pubkey());
    env.fails(&[ix], &[&u], "NotPending");
}

/// A second home chain: the same note number there is another note, with its own inbox, book and positions, and
/// each home's gateway reaches only its own inbox.
#[test]
fn a_second_home_chain_has_its_own_notes() {
    let mut env = opened();
    let o = env.owner.insecure_clone();
    let u = env.user.insecure_clone();
    // Only the owner adds a home.
    env.home = OTHER;
    let ix = env.set_gateway_ix(&u.pubkey(), other_gateway());
    env.fails(&[ix], &[&u], "OnlyOwner");
    let ix = env.set_gateway_ix(&o.pubkey(), other_gateway());
    env.ok(&[ix], &[&o]);
    assert_ne!(env.inbox_of(), env.inbox);

    // The first home's gateway cannot speak for the second, nor the second's for the first.
    let msg = open(2 * PRICE, 10, NOW + 3600, 1);
    let ix = env.execute_ix(OTHER, gateway().to_vec(), msg.clone());
    env.fails(&[ix], &[&u], "UnknownSender");
    let ix = env.execute_ix(HOME, other_gateway().to_vec(), msg.clone());
    env.fails(&[ix], &[&u], "UnknownSender");

    // The same note number, offered by the second home at another price.
    env.deliver(msg);
    let ix = env.apply_open_ix(0, &u.pubkey());
    env.ok(&[ix], &[&u]);
    let second: Note = env.account(&env.note());
    env.home = HOME;
    let first: Note = env.account(&env.note());
    assert_eq!((first.price, first.cap, second.price, second.cap), (PRICE, 100, 2 * PRICE, 10));

    // A subscription to the second home's note goes to its gateway and is answered through its inbox.
    env.home = OTHER;
    let before = env.tokens_of(&u.pubkey());
    let ix = env.subscribe_ix(&u.pubkey(), 3, MAX_FEE, false, true);
    env.ok(&[ix], &[&u]);
    assert_eq!(before - env.tokens_of(&u.pubkey()), 6 * PRICE);
    let sub_key = env.sub(1);
    let sub: Sub = env.account(&sub_key);
    assert_eq!((sub.home, sub.units), (OTHER, 3));
    let out: mock_ccip::Outbox = env.account(&env.outbox);
    assert_eq!((out.dest_chain_selector, out.receiver.clone()), (OTHER, other_gateway().to_vec()));

    // The first home's gateway cannot answer it: its message lands in the first home's inbox, which this
    // subscription does not read.
    env.home = HOME;
    env.deliver(confirmed(&sub.id, &u.pubkey(), 3));
    env.home = OTHER;
    let ix = env.apply_confirmed_ix(0, &sub_key, &u.pubkey(), &u.pubkey());
    env.fails(&[ix], &[&u], "NotInInbox");
    env.deliver(confirmed(&sub.id, &u.pubkey(), 3));
    let ix = env.apply_confirmed_ix(1, &sub_key, &u.pubkey(), &u.pubkey());
    env.ok(&[ix], &[&u]);
    let p: Position = env.account(&env.position(&u.pubkey()));
    assert_eq!(p.units, 3);
    let n: Note = env.account(&env.note());
    assert_eq!((n.sold, n.proceeds), (3, 6 * PRICE));
    // Nothing moved in the first home's note.
    env.home = HOME;
    let n: Note = env.account(&env.note());
    assert_eq!((n.sold, n.pending), (0, 0));

    // A claim on the second home's note goes to the second home.
    env.home = OTHER;
    let ix = env.claim_ix(&u.pubkey(), 1, [0; 20]);
    env.ok(&[ix], &[&u]);
    let out: mock_ccip::Outbox = env.account(&env.outbox);
    assert_eq!(out.dest_chain_selector, OTHER);
    // And none on the first home's, where the wallet holds nothing.
    env.home = HOME;
    let ix = env.claim_ix(&u.pubkey(), 1, [0; 20]);
    assert!(env.send(&[ix], &[&u]).is_err());
}
