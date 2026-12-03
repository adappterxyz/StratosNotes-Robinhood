//! notes_vault against a stand-in for the CCIP router and off-ramp (mock_ccip), in litesvm.
//! Build the programs first: `cargo build-sbf` in solana/.

use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::associated_token::{
    get_associated_token_address_with_program_id, spl_associated_token_account,
};
use anchor_spl::token_2022::spl_token_2022::{
    self,
    extension::{transfer_fee, ExtensionType, StateWithExtensions},
    state::{Account as TokenAccountState, Mint as MintState},
};
use litesvm::{types::TransactionResult, LiteSVM};
use notes_vault::{Any2SvmMessage, Inbox, State, TokenConfig, KIND_LOCKED, KIND_RELEASE};
use solana_sdk::{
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

fn gateway() -> [u8; 32] {
    let mut g = [0u8; 32];
    g[12..].copy_from_slice(&[0x5D; 20]);
    g
}

fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}

struct Env {
    svm: LiteSVM,
    owner: Keypair,
    user: Keypair,
    state: Pubkey,
    inbox: Pubkey,
    vault: Pubkey,
    sender: Pubkey,
    outbox: Pubkey,
}

impl Env {
    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionResult {
        self.svm.expire_blockhash();
        let tx = Transaction::new_signed_with_payer(
            ixs,
            Some(&signers[0].pubkey()),
            signers,
            self.svm.latest_blockhash(),
        );
        self.svm.send_transaction(tx)
    }

    fn ok(&mut self, ixs: &[Instruction], signers: &[&Keypair]) {
        if let Err(e) = self.send(ixs, signers) {
            panic!("transaction failed: {:?}\n{}", e.err, e.meta.logs.join("\n"));
        }
    }

    /// The transaction must fail with this error name in its logs.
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

    fn tokens(&self, account: &Pubkey) -> u64 {
        match self.svm.get_account(account) {
            Some(a) => StateWithExtensions::<TokenAccountState>::unpack(&a.data).unwrap().base.amount,
            None => 0,
        }
    }

    fn lamports(&self, key: &Pubkey) -> u64 {
        self.svm.get_balance(key).unwrap_or(0)
    }

    /// A mint under `token_program` (with a transfer fee if asked), owned by the env's owner.
    fn mint(&mut self, token_program: &Pubkey, decimals: u8, with_fee: bool) -> Pubkey {
        let mint = Keypair::new();
        let exts: &[ExtensionType] = if with_fee { &[ExtensionType::TransferFeeConfig] } else { &[] };
        let len = if *token_program == spl_token_2022::ID {
            ExtensionType::try_calculate_account_len::<MintState>(exts).unwrap()
        } else {
            82
        };
        let rent = self.svm.minimum_balance_for_rent_exemption(len);
        let owner = self.owner.pubkey();
        let mut ixs =
            vec![system_instruction::create_account(&owner, &mint.pubkey(), rent, len as u64, token_program)];
        if with_fee {
            ixs.push(
                transfer_fee::instruction::initialize_transfer_fee_config(
                    token_program,
                    &mint.pubkey(),
                    Some(&owner),
                    Some(&owner),
                    100,
                    1_000_000,
                )
                .unwrap(),
            );
        }
        ixs.push(
            spl_token_2022::instruction::initialize_mint2(token_program, &mint.pubkey(), &owner, None, decimals)
                .unwrap(),
        );
        let o = self.owner.insecure_clone();
        self.ok(&ixs, &[&o, &mint]);
        mint.pubkey()
    }

    /// Give `wallet` an associated token account with `amount`.
    fn fund(&mut self, token_program: &Pubkey, mint: &Pubkey, wallet: &Pubkey, amount: u64) -> Pubkey {
        let ata = get_associated_token_address_with_program_id(wallet, mint, token_program);
        let owner = self.owner.pubkey();
        let o = self.owner.insecure_clone();
        self.ok(
            &[
                spl_associated_token_account::instruction::create_associated_token_account_idempotent(
                    &owner,
                    wallet,
                    mint,
                    token_program,
                ),
                spl_token_2022::instruction::mint_to(token_program, mint, &ata, &owner, &[], amount).unwrap(),
            ],
            &[&o],
        );
        ata
    }

    fn set_token_ix(&self, mint: &Pubkey, allowed: bool, authority: &Pubkey) -> Instruction {
        Instruction {
            program_id: notes_vault::ID,
            accounts: notes_vault::accounts::SetToken {
                state: self.state,
                token_config: pda(&[notes_vault::TOKEN_SEED, mint.as_ref()], &notes_vault::ID),
                mint: *mint,
                authority: *authority,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: notes_vault::instruction::SetToken { allowed }.data(),
        }
    }

    fn lock_ix(&self, token_program: &Pubkey, mint: &Pubkey, user: &Pubkey, amount: u64, max_fee: u64) -> Instruction {
        self.lock_ix_with(token_program, mint, user, amount, max_fee, mock_ccip::ID, true)
    }

    #[allow(clippy::too_many_arguments)]
    fn lock_ix_with(
        &self,
        token_program: &Pubkey,
        mint: &Pubkey,
        user: &Pubkey,
        amount: u64,
        max_fee: u64,
        router: Pubkey,
        with_sender: bool,
    ) -> Instruction {
        let mut accounts = notes_vault::accounts::Lock {
            state: self.state,
            token_config: pda(&[notes_vault::TOKEN_SEED, mint.as_ref()], &notes_vault::ID),
            mint: *mint,
            user_token: get_associated_token_address_with_program_id(user, mint, token_program),
            vault_token: get_associated_token_address_with_program_id(&self.vault, mint, token_program),
            vault: self.vault,
            ccip_sender: self.sender,
            user: *user,
            router,
            token_program: *token_program,
            associated_token_program: spl_associated_token_account::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None);
        // The router's ccip_send accounts (the mock's: outbox, sender, system program).
        accounts.push(AccountMeta::new(self.outbox, false));
        if with_sender {
            accounts.push(AccountMeta::new(self.sender, false));
        }
        accounts.push(AccountMeta::new_readonly(system_program::ID, false));
        Instruction {
            program_id: notes_vault::ID,
            accounts,
            data: notes_vault::instruction::Lock { amount, beneficiary: [0xA1; 20], max_fee }.data(),
        }
    }

    /// Deliver a message to the vault as the off-ramp for `source` would.
    fn execute_ix(&self, source: u64, sender: Vec<u8>, data: Vec<u8>, id: u8, payer: &Pubkey) -> Instruction {
        let _ = payer;
        let mut accounts = mock_ccip::accounts::Execute {
            receiver: notes_vault::ID,
            signer: pda(&[mock_ccip::EXTERNAL_EXECUTION_CONFIG_SEED, notes_vault::ID.as_ref()], &mock_ccip::ID),
            this_program: mock_ccip::ID,
            allowed_offramp: pda(
                &[mock_ccip::ALLOWED_OFFRAMP_SEED, &source.to_le_bytes(), mock_ccip::ID.as_ref()],
                &mock_ccip::ID,
            ),
        }
        .to_account_metas(None);
        // What the gateway lists in its extra args: the state, then the inbox (writable: bitmap 2).
        accounts.push(AccountMeta::new_readonly(self.state, false));
        accounts.push(AccountMeta::new(self.inbox, false));
        Instruction {
            program_id: mock_ccip::ID,
            accounts,
            data: mock_ccip::instruction::Execute {
                message: mock_ccip::Any2SvmMessage {
                    message_id: [id; 32],
                    source_chain_selector: source,
                    sender,
                    data,
                    token_amounts: vec![],
                },
                writable_bitmap: 2,
            }
            .data(),
        }
    }

    fn settle_ix(&self, token_program: &Pubkey, mint: &Pubkey, recipient: &Pubkey, index: u8, payer: &Pubkey) -> Instruction {
        Instruction {
            program_id: notes_vault::ID,
            accounts: notes_vault::accounts::Settle {
                state: self.state,
                inbox: self.inbox,
                token_config: pda(&[notes_vault::TOKEN_SEED, mint.as_ref()], &notes_vault::ID),
                mint: *mint,
                vault: self.vault,
                vault_token: get_associated_token_address_with_program_id(&self.vault, mint, token_program),
                recipient: *recipient,
                recipient_token: get_associated_token_address_with_program_id(recipient, mint, token_program),
                payer: *payer,
                token_program: *token_program,
                associated_token_program: spl_associated_token_account::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: notes_vault::instruction::Settle { index }.data(),
        }
    }
}

fn release(id: u8, to: &Pubkey, mint: &Pubkey, amount: u64) -> Vec<u8> {
    notes_vault::encode_message(KIND_RELEASE, &[id; 32], &to.to_bytes(), &mint.to_bytes(), amount)
}

fn setup() -> Env {
    let mut svm = LiteSVM::new();
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../target/deploy");
    svm.add_program_from_file(notes_vault::ID, format!("{dir}/notes_vault.so")).expect("run cargo build-sbf first");
    svm.add_program_from_file(mock_ccip::ID, format!("{dir}/mock_ccip.so")).expect("run cargo build-sbf first");
    let owner = Keypair::new();
    let user = Keypair::new();
    svm.airdrop(&owner.pubkey(), 100 * SOL).unwrap();
    svm.airdrop(&user.pubkey(), 100 * SOL).unwrap();
    let mut env = Env {
        svm,
        state: pda(&[notes_vault::STATE_SEED], &notes_vault::ID),
        inbox: pda(&[notes_vault::INBOX_SEED], &notes_vault::ID),
        vault: pda(&[notes_vault::VAULT_SEED], &notes_vault::ID),
        sender: pda(&[notes_vault::CCIP_SENDER_SEED], &notes_vault::ID),
        outbox: pda(&[mock_ccip::OUTBOX_SEED], &mock_ccip::ID),
        owner,
        user,
    };
    let o = env.owner.insecure_clone();
    let init = Instruction {
        program_id: notes_vault::ID,
        accounts: notes_vault::accounts::Initialize {
            state: env.state,
            inbox: env.inbox,
            ccip_sender: env.sender,
            vault: env.vault,
            authority: o.pubkey(),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: notes_vault::instruction::Initialize {
            router: mock_ccip::ID,
            home_selector: HOME,
            home_gateway: gateway(),
            extra_args: vec![0x18, 0x1d, 0xcf, 0x10, 1, 2, 3],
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
    env.ok(&ixs, &[&o]);
    env
}

/// A Token-2022 mint (as xStocks are), allowed, with the user holding 10 tokens of 8 decimals.
fn with_token(env: &mut Env) -> Pubkey {
    let mint = env.mint(&spl_token_2022::ID, 8, false);
    let o = env.owner.insecure_clone();
    let ix = env.set_token_ix(&mint, true, &o.pubkey());
    env.ok(&[ix], &[&o]);
    let user = env.user.pubkey();
    env.fund(&spl_token_2022::ID, &mint, &user, 10_0000_0000);
    mint
}

#[test]
fn lock_moves_tokens_and_sends_locked_to_the_gateway() {
    let mut env = setup();
    let mint = with_token(&mut env);
    let u = env.user.insecure_clone();
    let t22 = spl_token_2022::ID;
    let floor = env.lamports(&env.sender);
    assert!(floor > 0, "the sender is rent-exempt from the start");
    let before = env.lamports(&u.pubkey());

    let ix = env.lock_ix(&t22, &mint, &u.pubkey(), 3_0000_0000, 50_000_000);
    env.ok(&[ix], &[&u]);

    let vault_token = get_associated_token_address_with_program_id(&env.vault, &mint, &t22);
    assert_eq!(env.tokens(&vault_token), 3_0000_0000);
    let cfg: TokenConfig = env.account(&pda(&[notes_vault::TOKEN_SEED, mint.as_ref()], &notes_vault::ID));
    assert_eq!(cfg.locked, 3_0000_0000);

    // The message: to the home chain's gateway, from the vault's sender address, in the gateway's bytes.
    let out: mock_ccip::Outbox = env.account(&env.outbox);
    assert_eq!(out.count, 1);
    assert_eq!(out.dest_chain_selector, HOME);
    assert_eq!(out.sender, env.sender, "the gateway must be configured with this address, not the program id");
    assert_eq!(out.receiver, gateway().to_vec());
    assert_eq!(out.extra_args, vec![0x18, 0x1d, 0xcf, 0x10, 1, 2, 3]);
    let (kind, id1, account, token, amount) = notes_vault::decode_message(&out.data).unwrap();
    assert_eq!(kind, KIND_LOCKED);
    let mut beneficiary = [0u8; 32];
    beneficiary[12..].copy_from_slice(&[0xA1; 20]);
    assert_eq!(account, beneficiary, "an EVM address, left-padded");
    assert_eq!(token, mint.to_bytes());
    assert_eq!(amount, 3_0000_0000);

    // The fee: the router's fee left the user (plus rent for the vault's token account and the transaction
    // fee), not the 0.05 SOL maximum; the sender address is back at its floor.
    assert_eq!(env.lamports(&env.sender), floor);
    let spent = before - env.lamports(&u.pubkey());
    assert!(spent >= FEE && spent < FEE + 5_000_000, "spent {spent}");

    // A second lock has its own id.
    let ix = env.lock_ix(&t22, &mint, &u.pubkey(), 1_0000_0000, 50_000_000);
    env.ok(&[ix], &[&u]);
    let out: mock_ccip::Outbox = env.account(&env.outbox);
    let (_, id2, ..) = notes_vault::decode_message(&out.data).unwrap();
    assert_ne!(id1, id2);
    let state: State = env.account(&env.state);
    assert_eq!(state.locks, 2);
    assert_eq!(env.tokens(&vault_token), 4_0000_0000);
}

#[test]
fn lock_refusals() {
    let mut env = setup();
    let mint = with_token(&mut env);
    let u = env.user.insecure_clone();
    let o = env.owner.insecure_clone();
    let t22 = spl_token_2022::ID;

    let ix = env.lock_ix(&t22, &mint, &u.pubkey(), 0, 50_000_000);
    env.fails(&[ix], &[&u], "BadInputs");
    // The fee the router asks is above what the user allows.
    let ix = env.lock_ix(&t22, &mint, &u.pubkey(), 1, FEE - 1);
    env.fails(&[ix], &[&u], "FeeAboveMax");
    // Another program in the router's place.
    let ix = env.lock_ix_with(&t22, &mint, &u.pubkey(), 1, 50_000_000, notes_vault::ID, true);
    env.fails(&[ix], &[&u], "WrongAccount");
    // Router accounts without the vault's sender: nothing would sign the message.
    let ix = env.lock_ix_with(&t22, &mint, &u.pubkey(), 1, 50_000_000, mock_ccip::ID, false);
    env.fails(&[ix], &[&u], "SenderMissing");

    // A token that is not allowed (or no longer).
    let other = env.mint(&t22, 6, false);
    env.fund(&t22, &other, &u.pubkey(), 100);
    let ix = env.lock_ix(&t22, &other, &u.pubkey(), 1, 50_000_000);
    assert!(env.send(&[ix], &[&u]).is_err(), "no token config");
    let ix = env.set_token_ix(&mint, false, &o.pubkey());
    env.ok(&[ix], &[&o]);
    let ix = env.lock_ix(&t22, &mint, &u.pubkey(), 1, 50_000_000);
    env.fails(&[ix], &[&u], "TokenNotAllowed");
    let ix = env.set_token_ix(&mint, true, &o.pubkey());
    env.ok(&[ix], &[&o]);

    // A mint with a transfer fee can never be allowed.
    let fee_mint = env.mint(&t22, 6, true);
    let ix = env.set_token_ix(&fee_mint, true, &o.pubkey());
    env.fails(&[ix], &[&o], "UnsupportedMint");

    // Owner only; paused stops locks.
    let ix = env.set_token_ix(&other, true, &u.pubkey());
    env.fails(&[ix], &[&u], "OnlyOwner");
    let pause = |authority: &Pubkey, paused: bool| Instruction {
        program_id: notes_vault::ID,
        accounts: notes_vault::accounts::OwnerOnly { state: pda(&[notes_vault::STATE_SEED], &notes_vault::ID), authority: *authority }
            .to_account_metas(None),
        data: notes_vault::instruction::SetPaused { paused }.data(),
    };
    env.fails(&[pause(&u.pubkey(), true)], &[&u], "OnlyOwner");
    env.ok(&[pause(&o.pubkey(), true)], &[&o]);
    let ix = env.lock_ix(&t22, &mint, &u.pubkey(), 1, 50_000_000);
    env.fails(&[ix], &[&u], "Paused");
    env.ok(&[pause(&o.pubkey(), false)], &[&o]);
    let ix = env.lock_ix(&t22, &mint, &u.pubkey(), 1, 50_000_000);
    env.ok(&[ix], &[&u]);
}

#[test]
fn classic_spl_token_locks_too() {
    let mut env = setup();
    let spl = anchor_spl::token::ID;
    let mint = env.mint(&spl, 6, false);
    let o = env.owner.insecure_clone();
    let u = env.user.insecure_clone();
    let ix = env.set_token_ix(&mint, true, &o.pubkey());
    env.ok(&[ix], &[&o]);
    env.fund(&spl, &mint, &u.pubkey(), 500_000_000);
    let ix = env.lock_ix(&spl, &mint, &u.pubkey(), 200_000_000, 50_000_000);
    env.ok(&[ix], &[&u]);
    assert_eq!(env.tokens(&get_associated_token_address_with_program_id(&env.vault, &mint, &spl)), 200_000_000);
}

#[test]
fn release_goes_to_the_inbox_then_anyone_settles_it() {
    let mut env = setup();
    let mint = with_token(&mut env);
    let u = env.user.insecure_clone();
    let o = env.owner.insecure_clone();
    let t22 = spl_token_2022::ID;
    let ix = env.lock_ix(&t22, &mint, &u.pubkey(), 5_0000_0000, 50_000_000);
    env.ok(&[ix], &[&u]);

    // The home gateway releases 2 tokens to a holder who has never held this token on Solana.
    let holder = Pubkey::new_unique();
    let ix = env.execute_ix(HOME, gateway().to_vec(), release(1, &holder, &mint, 2_0000_0000), 1, &o.pubkey());
    env.ok(&[ix], &[&o]);
    let inbox: Inbox = env.account(&env.inbox);
    assert_eq!(inbox.entries.len(), 1);
    assert_eq!((inbox.entries[0].to, inbox.entries[0].amount, inbox.entries[0].settled), (holder, 2_0000_0000, false));
    let holder_token = get_associated_token_address_with_program_id(&holder, &mint, &t22);
    assert_eq!(env.tokens(&holder_token), 0, "nothing moves until it is settled");

    // The same release again (a replay) changes nothing.
    let ix = env.execute_ix(HOME, gateway().to_vec(), release(1, &holder, &mint, 2_0000_0000), 9, &o.pubkey());
    env.ok(&[ix], &[&o]);
    let inbox: Inbox = env.account(&env.inbox);
    assert_eq!(inbox.entries.len(), 1);

    // Settlement must match the entry.
    let stranger = Pubkey::new_unique();
    let ix = env.settle_ix(&t22, &mint, &stranger, 0, &u.pubkey());
    env.fails(&[ix], &[&u], "WrongAccount");
    let ix = env.settle_ix(&t22, &mint, &holder, 1, &u.pubkey());
    env.fails(&[ix], &[&u], "NotInInbox");

    // Anyone settles: here the user pays for the holder's token account.
    let ix = env.settle_ix(&t22, &mint, &holder, 0, &u.pubkey());
    env.ok(&[ix], &[&u]);
    assert_eq!(env.tokens(&holder_token), 2_0000_0000);
    let vault_token = get_associated_token_address_with_program_id(&env.vault, &mint, &t22);
    assert_eq!(env.tokens(&vault_token), 3_0000_0000);
    let cfg: TokenConfig = env.account(&pda(&[notes_vault::TOKEN_SEED, mint.as_ref()], &notes_vault::ID));
    assert_eq!(cfg.locked, 3_0000_0000);

    // Once only; and a replay after settlement is still known.
    let ix = env.settle_ix(&t22, &mint, &holder, 0, &u.pubkey());
    env.fails(&[ix], &[&u], "NotInInbox");
    let ix = env.execute_ix(HOME, gateway().to_vec(), release(1, &holder, &mint, 2_0000_0000), 10, &o.pubkey());
    env.ok(&[ix], &[&o]);
    let inbox: Inbox = env.account(&env.inbox);
    assert_eq!(inbox.entries.len(), 1);
    assert_eq!(env.tokens(&holder_token), 2_0000_0000);

    // A gateway reported by its 20 bytes is the same gateway.
    let ix = env.execute_ix(HOME, vec![0x5D; 20], release(2, &holder, &mint, 1_0000_0000), 2, &o.pubkey());
    env.ok(&[ix], &[&o]);
    let ix = env.settle_ix(&t22, &mint, &holder, 1, &o.pubkey());
    env.ok(&[ix], &[&o]);
    assert_eq!(env.tokens(&holder_token), 3_0000_0000);

    // More than is locked cannot be paid.
    let ix = env.execute_ix(HOME, gateway().to_vec(), release(3, &holder, &mint, 9_0000_0000), 3, &o.pubkey());
    env.ok(&[ix], &[&o]);
    let ix = env.settle_ix(&t22, &mint, &holder, 2, &o.pubkey());
    env.fails(&[ix], &[&o], "NotLocked");
}

#[test]
fn release_only_from_the_home_gateway_through_the_off_ramp() {
    let mut env = setup();
    let mint = with_token(&mut env);
    let o = env.owner.insecure_clone();
    let holder = Pubkey::new_unique();
    let data = release(1, &holder, &mint, 1);

    // Another contract on the home chain.
    let mut other = gateway();
    other[31] ^= 1;
    let ix = env.execute_ix(HOME, other.to_vec(), data.clone(), 1, &o.pubkey());
    env.fails(&[ix], &[&o], "UnknownSender");
    // The gateway's address on another chain (the router allows this off-ramp there too).
    let ix = env.execute_ix(OTHER, gateway().to_vec(), data.clone(), 1, &o.pubkey());
    env.fails(&[ix], &[&o], "UnknownSender");
    // A LOCKED is never accepted inbound; nor a short payload.
    let locked = notes_vault::encode_message(KIND_LOCKED, &[1; 32], &holder.to_bytes(), &mint.to_bytes(), 1);
    let ix = env.execute_ix(HOME, gateway().to_vec(), locked, 1, &o.pubkey());
    env.fails(&[ix], &[&o], "WrongKind");
    let ix = env.execute_ix(HOME, gateway().to_vec(), data[..100].to_vec(), 1, &o.pubkey());
    env.fails(&[ix], &[&o], "BadMessage");

    // Calling ccip_receive directly: nobody but the off-ramp can sign as its address.
    let authority = pda(&[notes_vault::EXTERNAL_EXECUTION_CONFIG_SEED, notes_vault::ID.as_ref()], &mock_ccip::ID);
    let mut accounts = notes_vault::accounts::CcipReceive {
        authority,
        offramp_program: mock_ccip::ID,
        allowed_offramp: pda(
            &[notes_vault::ALLOWED_OFFRAMP_SEED, &HOME.to_le_bytes(), mock_ccip::ID.as_ref()],
            &mock_ccip::ID,
        ),
        state: env.state,
        inbox: env.inbox,
    }
    .to_account_metas(None);
    accounts[0].is_signer = false;
    let message = Any2SvmMessage {
        message_id: [1; 32],
        source_chain_selector: HOME,
        sender: gateway().to_vec(),
        data: data.clone(),
        token_amounts: vec![],
    };
    let ix = Instruction {
        program_id: notes_vault::ID,
        accounts,
        data: notes_vault::instruction::CcipReceive { message: message.clone() }.data(),
    };
    assert!(env.send(&[ix], &[&o]).is_err());
    // A caller signing as itself, claiming to be an off-ramp: its address is not the off-ramp's.
    let mut accounts = notes_vault::accounts::CcipReceive {
        authority: o.pubkey(),
        offramp_program: mock_ccip::ID,
        allowed_offramp: pda(
            &[notes_vault::ALLOWED_OFFRAMP_SEED, &HOME.to_le_bytes(), mock_ccip::ID.as_ref()],
            &mock_ccip::ID,
        ),
        state: env.state,
        inbox: env.inbox,
    }
    .to_account_metas(None);
    accounts[0].is_signer = true;
    let ix = Instruction {
        program_id: notes_vault::ID,
        accounts,
        data: notes_vault::instruction::CcipReceive { message }.data(),
    };
    env.fails(&[ix], &[&o], "ConstraintSeeds");

    let inbox: Inbox = env.account(&env.inbox);
    assert!(inbox.entries.is_empty());
}

#[test]
fn a_full_inbox_refuses_until_one_is_settled() {
    let mut env = setup();
    let mint = with_token(&mut env);
    let u = env.user.insecure_clone();
    let o = env.owner.insecure_clone();
    let t22 = spl_token_2022::ID;
    let ix = env.lock_ix(&t22, &mint, &u.pubkey(), 9_0000_0000, 50_000_000);
    env.ok(&[ix], &[&u]);
    let holder = Pubkey::new_unique();
    for i in 0..notes_vault::INBOX_CAPACITY as u8 {
        let ix = env.execute_ix(HOME, gateway().to_vec(), release(i + 1, &holder, &mint, 1000), i + 1, &o.pubkey());
        env.ok(&[ix], &[&o]);
    }
    let ix = env.execute_ix(HOME, gateway().to_vec(), release(200, &holder, &mint, 1000), 200, &o.pubkey());
    env.fails(&[ix], &[&o], "InboxFull");
    // Settle the fifth; the refused message is executed again and takes its slot.
    let ix = env.settle_ix(&t22, &mint, &holder, 4, &o.pubkey());
    env.ok(&[ix], &[&o]);
    let ix = env.execute_ix(HOME, gateway().to_vec(), release(200, &holder, &mint, 1000), 201, &o.pubkey());
    env.ok(&[ix], &[&o]);
    let inbox: Inbox = env.account(&env.inbox);
    assert_eq!(inbox.entries.len(), notes_vault::INBOX_CAPACITY);
    assert_eq!(inbox.entries[4].id, [200u8; 32]);
    assert!(!inbox.entries[4].settled);
    let ix = env.settle_ix(&t22, &mint, &holder, 4, &o.pubkey());
    env.ok(&[ix], &[&o]);
    assert_eq!(env.tokens(&get_associated_token_address_with_program_id(&holder, &mint, &t22)), 2000);
}
