//! notes_access: invest in a note from Solana (docs/HUB-AND-SPOKES.md, docs/SOLANA.md part 2).
//!
//! Solana is a SPOKE of the note's home chain. An investor pays here, in USDC on Solana, once; the note's units
//! are issued at home to the hub (NoteHub.sol), which holds them for the investor's Solana wallet. This program
//! keeps the money until the hub confirms the units, records who holds what, and carries claims to the hub.
//!
//! - `apply_open`: the hub's OPEN: a note is offered here at a price per unit, up to a cap, until a closing time.
//! - `subscribe`: pay units x price into the program and send SUBSCRIBED to the hub.
//! - `apply_confirmed`: the hub's answer. Units issued: the wallet's position grows and the money becomes the
//!   note's proceeds. Refused (book closed or full at home): the money goes back to the wallet.
//! - `apply_proceeds`: the hub's PROCEEDS (the sponsor's "claim investment"): pay proceeds to the address the
//!   sponsor named. Never more than confirmed subscriptions brought in: money awaiting an answer cannot leave.
//! - `claim`: send CLAIM to the hub for what the note has paid on the wallet's units: paid on Solana through
//!   the hub's conversion route (the claimer bears its fee), or to a home-chain address, unconverted.
//!
//! A message to Solana names its accounts in advance and may not create any, so `ccip_receive` only writes the
//! hub's message to the inbox; anyone applies it (the `apply_*` instructions), paying for the accounts it needs.
//!
//! Message bytes are the hub's (HubMessages.sol): seven 32-byte words, big-endian:
//! kind, id, account, pid, amount, a, b.
//!
//! Homes: one program serves notes of several home chains. Each has a `Home` record (its gateway) and its own
//! inbox; a note, a position and a subscription belong to one home. The first home's accounts keep the addresses
//! they had when it was the only one (`home_tag`).
//!
//! Trust: a hub message is accepted only through the router's off-ramp for its home chain and only from that
//! home's gateway, which sends hub messages only for its hub. The owner sets the home gateway, the verifier and
//! the pause; it cannot move investors' money. Positions are not transferable here.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    keccak,
    program::{get_return_data, invoke, invoke_signed},
    system_instruction,
};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_2022::spl_token_2022::{
    self,
    extension::{
        transfer_fee::TransferFeeConfig, transfer_hook::TransferHook, BaseStateWithExtensions,
        StateWithExtensions,
    },
};
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("9dm1LhMm1BiRTjBbZbz9FqEtToj8rDT4SvDmwqUrnt8T");

pub const STATE_SEED: &[u8] = b"state";
pub const HOME_SEED: &[u8] = b"home";
pub const INBOX_SEED: &[u8] = b"inbox";
pub const NOTE_SEED: &[u8] = b"note";
pub const SUB_SEED: &[u8] = b"sub";
pub const POSITION_SEED: &[u8] = b"pos";
pub const ATTEST_SEED: &[u8] = b"attest";
/// Owns the program's token account.
pub const VAULT_SEED: &[u8] = b"vault";
/// Signs `ccip_send`: the address the home gateway sees as the sender.
pub const CCIP_SENDER_SEED: &[u8] = b"ccip_sender";
pub const EXTERNAL_EXECUTION_CONFIG_SEED: &[u8] = b"external_execution_config";
pub const ALLOWED_OFFRAMP_SEED: &[u8] = b"allowed_offramp";
pub const CCIP_SEND_DISCRIMINATOR: [u8; 8] = [108, 216, 134, 191, 249, 234, 33, 84];

pub const KIND_OPEN: u8 = 16;
pub const KIND_CONFIRMED: u8 = 17;
pub const KIND_PROCEEDS: u8 = 18;
pub const KIND_SUBSCRIBED: u8 = 32;
pub const KIND_CLAIM: u8 = 33;
pub const KIND_CANCEL: u8 = 34;
/// How long a subscription waits for the hub's answer before `cancel` may ask for it (and again), seconds.
pub const CANCEL_AFTER: i64 = 3600;
pub const MESSAGE_LEN: usize = 224;
pub const INBOX_CAPACITY: usize = 32;
pub const MAX_EXTRA_ARGS: usize = 64;

pub const SUB_PENDING: u8 = 1;
pub const SUB_CONFIRMED: u8 = 2;
pub const SUB_REFUNDED: u8 = 3;

#[program]
pub mod notes_access {
    use super::*;

    /// Create the state and the inbox, and fund the sender address with its rent minimum. `mint` is the cash
    /// investors pay in (USDC). `verifier`: who may attest wallets (the default key: anyone may subscribe).
    pub fn initialize(
        ctx: Context<Initialize>,
        router: Pubkey,
        home_selector: u64,
        home_gateway: [u8; 32],
        extra_args: Vec<u8>,
        verifier: Pubkey,
    ) -> Result<()> {
        require!(extra_args.len() <= MAX_EXTRA_ARGS, AccessError::BadInputs);
        require!(
            router != Pubkey::default() && home_selector != 0 && is_evm_address(&home_gateway),
            AccessError::BadInputs
        );
        check_mint(&ctx.accounts.mint.to_account_info())?;
        let s = &mut ctx.accounts.state;
        s.owner = ctx.accounts.authority.key();
        s.router = router;
        s.home_selector = home_selector;
        s.home_gateway = home_gateway;
        s.extra_args = extra_args;
        s.cash_mint = ctx.accounts.mint.key();
        s.verifier = verifier;
        s.sender_bump = ctx.bumps.ccip_sender;
        s.vault_bump = ctx.bumps.vault;
        let floor = Rent::get()?.minimum_balance(0);
        invoke(
            &system_instruction::transfer(&ctx.accounts.authority.key(), &ctx.accounts.ccip_sender.key(), floor),
            &[ctx.accounts.authority.to_account_info(), ctx.accounts.ccip_sender.to_account_info()],
        )?;
        Ok(())
    }

    /// Owner: point the program at a router, home chain and gateway, and set the extra args and the verifier.
    pub fn set_home(
        ctx: Context<OwnerOnly>,
        router: Pubkey,
        home_selector: u64,
        home_gateway: [u8; 32],
        extra_args: Vec<u8>,
        verifier: Pubkey,
    ) -> Result<()> {
        require!(extra_args.len() <= MAX_EXTRA_ARGS, AccessError::BadInputs);
        require!(
            router != Pubkey::default() && home_selector != 0 && is_evm_address(&home_gateway),
            AccessError::BadInputs
        );
        let s = &mut ctx.accounts.state;
        // The first home's selector is part of its accounts' addresses: it does not change.
        require!(home_selector == s.home_selector, AccessError::BadInputs);
        s.router = router;
        s.home_gateway = home_gateway;
        s.extra_args = extra_args;
        s.verifier = verifier;
        Ok(())
    }

    /// Owner: serve notes of the home chain `selector` through its hub's gateway (creating the home's record and
    /// inbox), or change that gateway or the extra args of messages sent to it.
    pub fn set_gateway(ctx: Context<SetGateway>, selector: u64, gateway: [u8; 32], extra_args: Vec<u8>) -> Result<()> {
        require!(extra_args.len() <= MAX_EXTRA_ARGS, AccessError::BadInputs);
        require!(selector != 0 && is_evm_address(&gateway), AccessError::BadInputs);
        let h = &mut ctx.accounts.home;
        h.selector = selector;
        h.gateway = gateway;
        h.extra_args = extra_args;
        emit!(GatewaySet { selector, gateway });
        Ok(())
    }

    /// Owner: stop or resume new subscriptions. Answers, refunds, proceeds and claims are never paused.
    pub fn set_paused(ctx: Context<OwnerOnly>, paused: bool) -> Result<()> {
        ctx.accounts.state.paused = paused;
        Ok(())
    }

    pub fn transfer_ownership(ctx: Context<OwnerOnly>, proposed: Pubkey) -> Result<()> {
        ctx.accounts.state.proposed_owner = proposed;
        Ok(())
    }

    pub fn accept_ownership(ctx: Context<AcceptOwnership>) -> Result<()> {
        let s = &mut ctx.accounts.state;
        s.owner = s.proposed_owner;
        s.proposed_owner = Pubkey::default();
        Ok(())
    }

    /// The verifier: record that `wallet` passed (or no longer passes) the checks subscribing needs.
    pub fn attest(ctx: Context<AttestWallet>, wallet: Pubkey, allowed: bool) -> Result<()> {
        let a = &mut ctx.accounts.attestation;
        a.wallet = wallet;
        a.allowed = allowed;
        Ok(())
    }

    /// Called by the CCIP off-ramp. Writes a hub message from the home gateway to the inbox.
    pub fn ccip_receive(ctx: Context<CcipReceive>, message: Any2SvmMessage) -> Result<()> {
        let home = &ctx.accounts.home;
        require!(message.source_chain_selector == home.selector, AccessError::UnknownSender);
        require!(is_home_gateway(&message.sender, &home.gateway), AccessError::UnknownSender);
        let m = decode_message(&message.data)?;
        require!(
            m.kind == KIND_OPEN || m.kind == KIND_CONFIRMED || m.kind == KIND_PROCEEDS,
            AccessError::WrongKind
        );
        let inbox = &mut ctx.accounts.inbox;
        if inbox.entries.iter().any(|e| e.id == m.id && e.kind == m.kind) {
            emit!(DuplicateMessage { id: m.id });
            return Ok(()); // succeed without effect, so a replay is marked done
        }
        let entry = Entry { kind: m.kind, id: m.id, account: m.account, pid: m.pid, amount: m.amount, a: m.a, b: m.b_u64()?, done: false };
        let index = if inbox.entries.len() < INBOX_CAPACITY {
            inbox.entries.push(entry);
            inbox.entries.len() - 1
        } else {
            let mut found = None;
            for k in 0..INBOX_CAPACITY {
                let i = (inbox.next as usize + k) % INBOX_CAPACITY;
                if inbox.entries[i].done {
                    found = Some(i);
                    break;
                }
            }
            let i = found.ok_or(AccessError::InboxFull)?;
            inbox.entries[i] = entry;
            inbox.next = ((i + 1) % INBOX_CAPACITY) as u8;
            i
        };
        inbox.received += 1;
        emit!(HubMessageReceived { kind: m.kind, id: m.id, index: index as u8, pid: m.pid, message_id: message.message_id });
        Ok(())
    }

    /// Anyone: apply an OPEN at index `index` of home `selector`'s inbox: its note `pid` is offered here on these
    /// terms.
    pub fn apply_open(ctx: Context<ApplyOpen>, index: u8, selector: u64, pid: [u8; 32]) -> Result<()> {
        let _ = selector;
        let e = take_entry(&mut ctx.accounts.inbox, index, KIND_OPEN)?;
        require!(e.pid == pid, AccessError::WrongAccount);
        let n = &mut ctx.accounts.note;
        n.pid = pid;
        // The price holds once units were sold or are awaiting an answer at it.
        if n.sold + n.pending == 0 || n.price == 0 {
            n.price = e.amount;
        }
        n.cap = e.a;
        n.closes_at = e.b as i64;
        emit!(NoteOpened { pid, price: n.price, cap: n.cap, closes_at: n.closes_at });
        Ok(())
    }

    /// Subscribe to `units` whole units of note `pid` of home `selector`: pays units x price in the cash mint. The CCIP fee is paid
    /// in SOL: at most `max_fee` lamports leave the caller, and what the router does not take comes back.
    /// Remaining accounts: the router's `ccip_send` accounts, in its order (the program's sender among them).
    pub fn subscribe<'info>(
        ctx: Context<'_, '_, 'info, 'info, Subscribe<'info>>,
        selector: u64,
        pid: [u8; 32],
        units: u64,
        max_fee: u64,
    ) -> Result<()> {
        let state = &ctx.accounts.state;
        require!(!state.paused, AccessError::Paused);
        if state.verifier != Pubkey::default() {
            let ok = ctx.accounts.attestation.as_ref().map(|a| a.allowed && a.wallet == ctx.accounts.user.key());
            require!(ok == Some(true), AccessError::NotVerified);
        }
        let n = &mut ctx.accounts.note;
        require!(units > 0, AccessError::BadInputs);
        require!(n.price > 0 && n.cap > 0, AccessError::NotOpen);
        require!(Clock::get()?.unix_timestamp <= n.closes_at, AccessError::NotOpen);
        let taken = n.sold.checked_add(n.pending).and_then(|t| t.checked_add(units)).ok_or(AccessError::BadInputs)?;
        require!(taken <= n.cap, AccessError::OverCap);
        let cash = units.checked_mul(n.price).ok_or(AccessError::BadInputs)?;
        n.pending += units;

        let before = ctx.accounts.vault_token.amount;
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.user_token.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault_token.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            cash,
            ctx.accounts.mint.decimals,
        )?;
        ctx.accounts.vault_token.reload()?;
        require!(ctx.accounts.vault_token.amount - before == cash, AccessError::TransferMismatch);

        let nonce = state.nonce + 1;
        let id = make_id(b"sub", nonce);
        let holder = ctx.accounts.user.key();
        let data = encode_message(KIND_SUBSCRIBED, &id, &holder.to_bytes(), &pid, units, 0, &[0u8; 32]);
        let message_id = send_home(
            &ctx.accounts.home,
            state.sender_bump,
            &ctx.accounts.router.to_account_info(),
            &ctx.accounts.ccip_sender.to_account_info(),
            &ctx.accounts.user.to_account_info(),
            ctx.remaining_accounts,
            data,
            max_fee,
        )?;

        let s = &mut ctx.accounts.sub;
        s.id = id;
        s.pid = pid;
        s.holder = holder;
        s.units = units;
        s.cash = cash;
        s.status = SUB_PENDING;
        s.asked_at = Clock::get()?.unix_timestamp;
        s.home = selector;
        ctx.accounts.state.nonce = nonce;
        emit!(Subscribed { id, pid, holder, units, cash, nonce, message_id });
        Ok(())
    }

    /// Anyone, for a subscription the hub has not answered for `CANCEL_AFTER`: ask the hub to refuse it (CANCEL).
    /// The hub answers with what it issued, zero unless the units already exist, and that answer refunds the
    /// wallet here (`apply_confirmed`). The program never refunds without it: only the hub knows whether the units
    /// were issued. May be asked again after another `CANCEL_AFTER`. Remaining accounts: as for `subscribe`.
    pub fn cancel<'info>(ctx: Context<'_, '_, 'info, 'info, Cancel<'info>>, max_fee: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let s = &mut ctx.accounts.sub;
        require!(s.status == SUB_PENDING, AccessError::NotPending);
        require!(now >= s.asked_at.saturating_add(CANCEL_AFTER), AccessError::TooEarly);
        s.asked_at = now;
        let data = encode_message(KIND_CANCEL, &s.id, &s.holder.to_bytes(), &s.pid, s.units, 0, &[0u8; 32]);
        let message_id = send_home(
            &ctx.accounts.home,
            ctx.accounts.state.sender_bump,
            &ctx.accounts.router.to_account_info(),
            &ctx.accounts.ccip_sender.to_account_info(),
            &ctx.accounts.user.to_account_info(),
            ctx.remaining_accounts,
            data,
            max_fee,
        )?;
        emit!(CancelSent { id: s.id, pid: s.pid, holder: s.holder, message_id });
        Ok(())
    }

    /// Anyone: apply the hub's answer at inbox `index` to its subscription: units to the wallet's position, or
    /// the money back to the wallet's token account (created if missing, at the caller's cost).
    pub fn apply_confirmed(ctx: Context<ApplyConfirmed>, index: u8) -> Result<()> {
        let e = take_entry(&mut ctx.accounts.inbox, index, KIND_CONFIRMED)?;
        let s = &mut ctx.accounts.sub;
        require!(s.id == e.id && s.pid == e.pid && s.status == SUB_PENDING, AccessError::WrongAccount);
        let n = &mut ctx.accounts.note;
        n.pending = n.pending.checked_sub(s.units).ok_or(AccessError::BadInputs)?;
        // The hub issues all the units or none.
        let confirmed = e.amount == s.units;
        if confirmed {
            s.status = SUB_CONFIRMED;
            n.sold += s.units;
            n.proceeds += s.cash;
            let p = &mut ctx.accounts.position;
            p.pid = s.pid;
            p.holder = s.holder;
            p.units += s.units;
        } else {
            s.status = SUB_REFUNDED;
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    TransferChecked {
                        from: ctx.accounts.vault_token.to_account_info(),
                        mint: ctx.accounts.mint.to_account_info(),
                        to: ctx.accounts.holder_token.to_account_info(),
                        authority: ctx.accounts.vault.to_account_info(),
                    },
                    &[&[VAULT_SEED, &[ctx.accounts.state.vault_bump]]],
                ),
                s.cash,
                ctx.accounts.mint.decimals,
            )?;
        }
        emit!(SubscriptionAnswered { id: s.id, pid: s.pid, holder: s.holder, units: s.units, cash: s.cash, confirmed });
        Ok(())
    }

    /// Anyone: apply a PROCEEDS at index `index` of home `selector`'s inbox: pay the note's proceeds to the
    /// recipient the sponsor named.
    pub fn apply_proceeds(ctx: Context<ApplyProceeds>, index: u8, selector: u64) -> Result<()> {
        let _ = selector;
        let e = take_entry(&mut ctx.accounts.inbox, index, KIND_PROCEEDS)?;
        require!(e.account == ctx.accounts.recipient.key().to_bytes(), AccessError::WrongAccount);
        let n = &mut ctx.accounts.note;
        require!(n.pid == e.pid, AccessError::WrongAccount);
        // Only what confirmed subscriptions brought in: money awaiting an answer is not the sponsor's yet.
        n.proceeds = n.proceeds.checked_sub(e.amount).ok_or(AccessError::AboveProceeds)?;
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault_token.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.recipient_token.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[&[VAULT_SEED, &[ctx.accounts.state.vault_bump]]],
            ),
            e.amount,
            ctx.accounts.mint.decimals,
        )?;
        emit!(ProceedsPaid { id: e.id, pid: e.pid, to: ctx.accounts.recipient.key(), amount: e.amount });
        Ok(())
    }

    /// Claim what note `pid` of home `selector` has paid on your units in its asset `asset`. `home_address` zero: paid here, on
    /// Solana, converted by the hub's route (its fee comes out of the payment). Otherwise: paid to that address
    /// on the home chain, unconverted, which always works. Remaining accounts: as for `subscribe`.
    pub fn claim<'info>(
        ctx: Context<'_, '_, 'info, 'info, Claim<'info>>,
        selector: u64,
        pid: [u8; 32],
        asset: u8,
        home_address: [u8; 20],
        max_fee: u64,
    ) -> Result<()> {
        require!(ctx.accounts.position.units > 0, AccessError::NoUnits);
        let state = &ctx.accounts.state;
        let nonce = state.nonce + 1;
        let id = make_id(b"claim", nonce);
        let holder = ctx.accounts.user.key();
        let mut b = [0u8; 32];
        b[12..].copy_from_slice(&home_address);
        let _ = selector;
        let data = encode_message(KIND_CLAIM, &id, &holder.to_bytes(), &pid, 0, asset as u64, &b);
        let message_id = send_home(
            &ctx.accounts.home,
            state.sender_bump,
            &ctx.accounts.router.to_account_info(),
            &ctx.accounts.ccip_sender.to_account_info(),
            &ctx.accounts.user.to_account_info(),
            ctx.remaining_accounts,
            data,
            max_fee,
        )?;
        ctx.accounts.state.nonce = nonce;
        emit!(Claimed { id, pid, holder, asset, home_address, message_id });
        Ok(())
    }
}

/// The part of a home's account addresses that names the home: nothing for the first home (its accounts were made
/// when it was the only one), the selector for every other. Seeds are hashed end to end, so an empty seed leaves
/// an address as it was.
pub fn home_tag(first: u64, selector: u64) -> Vec<u8> {
    if selector == first {
        Vec::new()
    } else {
        selector.to_le_bytes().to_vec()
    }
}

/// Send `data` to the home's gateway. The fee passes through the sender address: `max_fee` in before the send, the
/// rest back after it.
fn send_home<'info>(
    home: &Home,
    sender_bump: u8,
    router: &AccountInfo<'info>,
    sender: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    remaining: &[AccountInfo<'info>],
    data: Vec<u8>,
    max_fee: u64,
) -> Result<[u8; 32]> {
    let floor = Rent::get()?.minimum_balance(0);
    invoke(&system_instruction::transfer(payer.key, sender.key, max_fee), &[payer.clone(), sender.clone()])?;

    let mut ix_data = CCIP_SEND_DISCRIMINATOR.to_vec();
    ix_data.extend_from_slice(&home.selector.to_le_bytes());
    Svm2AnyMessage {
        receiver: home.gateway.to_vec(),
        data,
        token_amounts: vec![],
        fee_token: Pubkey::default(), // native SOL
        extra_args: home.extra_args.clone(),
    }
    .serialize(&mut ix_data)?;
    Vec::<u8>::new().serialize(&mut ix_data)?; // token indexes: no token in the message

    let metas: Vec<AccountMeta> = remaining
        .iter()
        .map(|a| {
            let signer = a.key == sender.key;
            if a.is_writable {
                AccountMeta::new(*a.key, signer)
            } else {
                AccountMeta::new_readonly(*a.key, signer)
            }
        })
        .collect();
    require!(metas.iter().any(|m| m.is_signer), AccessError::SenderMissing);
    let seeds: &[&[u8]] = &[CCIP_SENDER_SEED, &[sender_bump]];
    invoke_signed(&Instruction { program_id: *router.key, accounts: metas, data: ix_data }, remaining, &[seeds])?;
    let message_id: [u8; 32] = match get_return_data() {
        Some((program, d)) if program == *router.key && d.len() == 32 => d.try_into().unwrap(),
        _ => [0u8; 32],
    };
    // The router may take no more than the caller allowed: the sender's reserve is not the caller's to spend.
    require!(sender.lamports() >= floor, AccessError::FeeAboveMax);
    let left = sender.lamports() - floor;
    if left > 0 {
        invoke_signed(&system_instruction::transfer(sender.key, payer.key, left), &[sender.clone(), payer.clone()], &[seeds])?;
    }
    Ok(message_id)
}

/// Mark inbox entry `index` done and return it; it must be an open entry of `kind`.
fn take_entry(inbox: &mut Account<Inbox>, index: u8, kind: u8) -> Result<Entry> {
    let i = index as usize;
    require!(i < inbox.entries.len(), AccessError::NotInInbox);
    let e = inbox.entries[i];
    require!(!e.done && e.kind == kind, AccessError::NotInInbox);
    inbox.entries[i].done = true;
    Ok(e)
}

/// An id no other program or purpose makes: 24 bytes of a hash of (purpose, this program), then the nonce.
pub fn make_id(purpose: &[u8], nonce: u64) -> [u8; 32] {
    let mut id = keccak::hashv(&[purpose, crate::ID.as_ref()]).to_bytes();
    id[24..].copy_from_slice(&nonce.to_be_bytes());
    id
}

// -------------------------------------------------------------------------------------------------------------
// Messages
// -------------------------------------------------------------------------------------------------------------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct Svm2AnyMessage {
    pub receiver: Vec<u8>,
    pub data: Vec<u8>,
    pub token_amounts: Vec<SvmTokenAmount>,
    pub fee_token: Pubkey,
    pub extra_args: Vec<u8>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, Default)]
pub struct SvmTokenAmount {
    pub token: Pubkey,
    pub amount: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct Any2SvmMessage {
    pub message_id: [u8; 32],
    pub source_chain_selector: u64,
    pub sender: Vec<u8>,
    pub data: Vec<u8>,
    pub token_amounts: Vec<SvmTokenAmount>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HubMsg {
    pub kind: u8,
    pub id: [u8; 32],
    pub account: [u8; 32],
    pub pid: [u8; 32],
    pub amount: u64,
    pub a: u64,
    pub b: [u8; 32],
}

impl HubMsg {
    /// The last word as a number (a closing time); every message this program receives has one that fits.
    pub fn b_u64(&self) -> Result<u64> {
        require!(self.b[..24].iter().all(|x| *x == 0), AccessError::BadMessage);
        Ok(u64::from_be_bytes(self.b[24..].try_into().unwrap()))
    }
}

pub fn encode_message(kind: u8, id: &[u8; 32], account: &[u8; 32], pid: &[u8; 32], amount: u64, a: u64, b: &[u8; 32]) -> Vec<u8> {
    let mut d = vec![0u8; MESSAGE_LEN];
    d[31] = kind;
    d[32..64].copy_from_slice(id);
    d[64..96].copy_from_slice(account);
    d[96..128].copy_from_slice(pid);
    d[152..160].copy_from_slice(&amount.to_be_bytes());
    d[184..192].copy_from_slice(&a.to_be_bytes());
    d[192..224].copy_from_slice(b);
    d
}

pub fn decode_message(d: &[u8]) -> Result<HubMsg> {
    require!(d.len() == MESSAGE_LEN, AccessError::BadMessage);
    require!(d[..31].iter().all(|b| *b == 0), AccessError::BadMessage);
    // Amounts on Solana fit 8 bytes.
    require!(d[128..152].iter().all(|b| *b == 0) && d[160..184].iter().all(|b| *b == 0), AccessError::BadMessage);
    Ok(HubMsg {
        kind: d[31],
        id: d[32..64].try_into().unwrap(),
        account: d[64..96].try_into().unwrap(),
        pid: d[96..128].try_into().unwrap(),
        amount: u64::from_be_bytes(d[152..160].try_into().unwrap()),
        a: u64::from_be_bytes(d[184..192].try_into().unwrap()),
        b: d[192..224].try_into().unwrap(),
    })
}

fn is_evm_address(a: &[u8; 32]) -> bool {
    a[..12].iter().all(|b| *b == 0) && a[12..].iter().any(|b| *b != 0)
}

fn is_home_gateway(sender: &[u8], gateway: &[u8; 32]) -> bool {
    match sender.len() {
        32 => sender == gateway,
        20 => sender == &gateway[12..],
        _ => false,
    }
}

/// A Token-2022 mint must not take a fee on transfers nor run a hook program on them.
fn check_mint(mint: &AccountInfo) -> Result<()> {
    if *mint.owner != spl_token_2022::ID {
        return Ok(());
    }
    let data = mint.try_borrow_data()?;
    let m = StateWithExtensions::<spl_token_2022::state::Mint>::unpack(&data)?;
    require!(m.get_extension::<TransferFeeConfig>().is_err(), AccessError::UnsupportedMint);
    if let Ok(hook) = m.get_extension::<TransferHook>() {
        require!(Option::<Pubkey>::from(hook.program_id).is_none(), AccessError::UnsupportedMint);
    }
    Ok(())
}

// -------------------------------------------------------------------------------------------------------------
// Accounts
// -------------------------------------------------------------------------------------------------------------

#[account]
#[derive(InitSpace)]
pub struct State {
    pub owner: Pubkey,
    pub proposed_owner: Pubkey,
    pub router: Pubkey,
    /// The first home: its notes, positions and inbox have no home in their addresses (`home_tag`).
    pub home_selector: u64,
    /// Not read since homes have their own record (`Home`): the first home's gateway as it was last set here.
    pub home_gateway: [u8; 32],
    #[max_len(MAX_EXTRA_ARGS)]
    pub extra_args: Vec<u8>,
    /// What investors pay in.
    pub cash_mint: Pubkey,
    /// Who attests wallets; the default key: no attestation needed.
    pub verifier: Pubkey,
    pub paused: bool,
    /// Messages sent so far (subscriptions and claims): the nonce of the next id.
    pub nonce: u64,
    pub sender_bump: u8,
    pub vault_bump: u8,
}

/// A home chain this program serves.
#[account]
#[derive(InitSpace)]
pub struct Home {
    pub selector: u64,
    /// The hub's HomeGatewayV3 on the home chain, left-padded.
    pub gateway: [u8; 32],
    /// The extra args of a message to it.
    #[max_len(MAX_EXTRA_ARGS)]
    pub extra_args: Vec<u8>,
}

/// A note offered here.
#[account]
#[derive(InitSpace)]
pub struct Note {
    pub pid: [u8; 32],
    /// Cash base units per unit.
    pub price: u64,
    pub cap: u64,
    pub closes_at: i64,
    /// Units confirmed by the hub.
    pub sold: u64,
    /// Units paid for and awaiting the hub's answer.
    pub pending: u64,
    /// Cash from confirmed subscriptions not yet paid to the sponsor.
    pub proceeds: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Sub {
    pub id: [u8; 32],
    pub pid: [u8; 32],
    pub holder: Pubkey,
    pub units: u64,
    pub cash: u64,
    pub status: u8,
    /// When it was sent, or when the hub was last asked to cancel it.
    pub asked_at: i64,
    /// The note's home chain.
    pub home: u64,
}

/// A wallet's units of a note, held for it at home by the hub.
#[account]
#[derive(InitSpace)]
pub struct Position {
    pub pid: [u8; 32],
    pub holder: Pubkey,
    pub units: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Attestation {
    pub wallet: Pubkey,
    pub allowed: bool,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Debug)]
pub struct Entry {
    pub kind: u8,
    pub id: [u8; 32],
    pub account: [u8; 32],
    pub pid: [u8; 32],
    pub amount: u64,
    pub a: u64,
    pub b: u64,
    pub done: bool,
}

#[account]
#[derive(InitSpace)]
pub struct Inbox {
    /// Where the search for a done slot to reuse starts.
    pub next: u8,
    /// Hub messages received so far.
    pub received: u64,
    #[max_len(INBOX_CAPACITY)]
    pub entries: Vec<Entry>,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(init, payer = authority, space = 8 + State::INIT_SPACE, seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(init, payer = authority, space = 8 + Inbox::INIT_SPACE, seeds = [INBOX_SEED], bump)]
    pub inbox: Account<'info, Inbox>,
    /// CHECK: the program's sender address; holds lamports only.
    #[account(mut, seeds = [CCIP_SENDER_SEED], bump)]
    pub ccip_sender: UncheckedAccount<'info>,
    /// CHECK: owner of the program's token account.
    #[account(seeds = [VAULT_SEED], bump)]
    pub vault: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        payer = authority,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    #[account(mut, seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(address = state.owner @ AccessError::OnlyOwner)]
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(selector: u64)]
pub struct SetGateway<'info> {
    #[account(seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(
        init_if_needed,
        payer = authority,
        space = 8 + Home::INIT_SPACE,
        seeds = [HOME_SEED, selector.to_le_bytes().as_ref()],
        bump
    )]
    pub home: Account<'info, Home>,
    #[account(
        init_if_needed,
        payer = authority,
        space = 8 + Inbox::INIT_SPACE,
        seeds = [INBOX_SEED, home_tag(state.home_selector, selector).as_slice()],
        bump
    )]
    pub inbox: Account<'info, Inbox>,
    #[account(mut, address = state.owner @ AccessError::OnlyOwner)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AcceptOwnership<'info> {
    #[account(mut, seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(address = state.proposed_owner @ AccessError::OnlyOwner)]
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(wallet: Pubkey)]
pub struct AttestWallet<'info> {
    #[account(seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(
        init_if_needed,
        payer = verifier,
        space = 8 + Attestation::INIT_SPACE,
        seeds = [ATTEST_SEED, wallet.as_ref()],
        bump
    )]
    pub attestation: Account<'info, Attestation>,
    #[account(mut, address = state.verifier @ AccessError::OnlyVerifier)]
    pub verifier: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(message: Any2SvmMessage)]
pub struct CcipReceive<'info> {
    /// The off-ramp's signer for this program. Must be first.
    #[account(
        seeds = [EXTERNAL_EXECUTION_CONFIG_SEED, crate::ID.as_ref()],
        bump,
        seeds::program = offramp_program.key(),
    )]
    pub authority: Signer<'info>,
    /// CHECK: the off-ramp program; only derives the two addresses around it. Must be second.
    pub offramp_program: UncheckedAccount<'info>,
    /// CHECK: the router's record that this off-ramp serves the source chain. Must be third.
    #[account(
        owner = state.router @ AccessError::UnknownSender,
        seeds = [
            ALLOWED_OFFRAMP_SEED,
            message.source_chain_selector.to_le_bytes().as_ref(),
            offramp_program.key().as_ref()
        ],
        bump,
        seeds::program = state.router,
    )]
    pub allowed_offramp: UncheckedAccount<'info>,
    // From here: the accounts the gateway lists in its extra args (state, its home, then its inbox, writable).
    #[account(seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(seeds = [HOME_SEED, message.source_chain_selector.to_le_bytes().as_ref()], bump)]
    pub home: Account<'info, Home>,
    #[account(
        mut,
        seeds = [INBOX_SEED, home_tag(state.home_selector, message.source_chain_selector).as_slice()],
        bump
    )]
    pub inbox: Account<'info, Inbox>,
}

#[derive(Accounts)]
#[instruction(index: u8, selector: u64, pid: [u8; 32])]
pub struct ApplyOpen<'info> {
    #[account(seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(mut, seeds = [INBOX_SEED, home_tag(state.home_selector, selector).as_slice()], bump)]
    pub inbox: Account<'info, Inbox>,
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + Note::INIT_SPACE,
        seeds = [NOTE_SEED, home_tag(state.home_selector, selector).as_slice(), pid.as_ref()],
        bump
    )]
    pub note: Account<'info, Note>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(selector: u64, pid: [u8; 32])]
pub struct Subscribe<'info> {
    #[account(mut, seeds = [STATE_SEED], bump)]
    pub state: Box<Account<'info, State>>,
    #[account(seeds = [HOME_SEED, selector.to_le_bytes().as_ref()], bump)]
    pub home: Box<Account<'info, Home>>,
    #[account(mut, seeds = [NOTE_SEED, home_tag(state.home_selector, selector).as_slice(), pid.as_ref()], bump)]
    pub note: Box<Account<'info, Note>>,
    #[account(
        init,
        payer = user,
        space = 8 + Sub::INIT_SPACE,
        seeds = [SUB_SEED, (state.nonce + 1).to_le_bytes().as_ref()],
        bump
    )]
    pub sub: Box<Account<'info, Sub>>,
    #[account(seeds = [ATTEST_SEED, user.key().as_ref()], bump)]
    pub attestation: Option<Box<Account<'info, Attestation>>>,
    #[account(address = state.cash_mint @ AccessError::WrongAccount)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = mint, token::authority = user, token::token_program = token_program)]
    pub user_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: owner of the program's token account.
    #[account(seeds = [VAULT_SEED], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: the program's sender address.
    #[account(mut, seeds = [CCIP_SENDER_SEED], bump = state.sender_bump)]
    pub ccip_sender: UncheckedAccount<'info>,
    #[account(mut)]
    pub user: Signer<'info>,
    /// CHECK: the CCIP router program.
    #[account(address = state.router @ AccessError::WrongAccount, executable)]
    pub router: UncheckedAccount<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ApplyConfirmed<'info> {
    #[account(seeds = [STATE_SEED], bump)]
    pub state: Box<Account<'info, State>>,
    #[account(mut)]
    pub sub: Box<Account<'info, Sub>>,
    #[account(mut, seeds = [INBOX_SEED, home_tag(state.home_selector, sub.home).as_slice()], bump)]
    pub inbox: Box<Account<'info, Inbox>>,
    #[account(
        mut,
        seeds = [NOTE_SEED, home_tag(state.home_selector, sub.home).as_slice(), sub.pid.as_ref()],
        bump
    )]
    pub note: Box<Account<'info, Note>>,
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + Position::INIT_SPACE,
        seeds = [
            POSITION_SEED,
            home_tag(state.home_selector, sub.home).as_slice(),
            sub.pid.as_ref(),
            sub.holder.as_ref()
        ],
        bump
    )]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: the subscription's wallet.
    #[account(address = sub.holder @ AccessError::WrongAccount)]
    pub holder: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = holder,
        associated_token::token_program = token_program
    )]
    pub holder_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = state.cash_mint @ AccessError::WrongAccount)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    /// CHECK: owner of the program's token account.
    #[account(seeds = [VAULT_SEED], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(index: u8, selector: u64)]
pub struct ApplyProceeds<'info> {
    #[account(seeds = [STATE_SEED], bump)]
    pub state: Box<Account<'info, State>>,
    #[account(mut, seeds = [INBOX_SEED, home_tag(state.home_selector, selector).as_slice()], bump)]
    pub inbox: Box<Account<'info, Inbox>>,
    #[account(
        mut,
        seeds = [NOTE_SEED, home_tag(state.home_selector, selector).as_slice(), note.pid.as_ref()],
        bump
    )]
    pub note: Box<Account<'info, Note>>,
    /// CHECK: the recipient the message names (checked against the inbox).
    pub recipient: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = recipient,
        associated_token::token_program = token_program
    )]
    pub recipient_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = state.cash_mint @ AccessError::WrongAccount)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    /// CHECK: owner of the program's token account.
    #[account(seeds = [VAULT_SEED], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(selector: u64, pid: [u8; 32])]
pub struct Claim<'info> {
    #[account(mut, seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(seeds = [HOME_SEED, selector.to_le_bytes().as_ref()], bump)]
    pub home: Account<'info, Home>,
    #[account(
        seeds = [
            POSITION_SEED,
            home_tag(state.home_selector, selector).as_slice(),
            pid.as_ref(),
            user.key().as_ref()
        ],
        bump
    )]
    pub position: Account<'info, Position>,
    /// CHECK: the program's sender address.
    #[account(mut, seeds = [CCIP_SENDER_SEED], bump = state.sender_bump)]
    pub ccip_sender: UncheckedAccount<'info>,
    #[account(mut)]
    pub user: Signer<'info>,
    /// CHECK: the CCIP router program.
    #[account(address = state.router @ AccessError::WrongAccount, executable)]
    pub router: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Cancel<'info> {
    #[account(seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(mut)]
    pub sub: Account<'info, Sub>,
    #[account(seeds = [HOME_SEED, sub.home.to_le_bytes().as_ref()], bump)]
    pub home: Account<'info, Home>,
    /// CHECK: the program's sender address.
    #[account(mut, seeds = [CCIP_SENDER_SEED], bump = state.sender_bump)]
    pub ccip_sender: UncheckedAccount<'info>,
    #[account(mut)]
    pub user: Signer<'info>,
    /// CHECK: the CCIP router program.
    #[account(address = state.router @ AccessError::WrongAccount, executable)]
    pub router: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

// -------------------------------------------------------------------------------------------------------------
// Events and errors
// -------------------------------------------------------------------------------------------------------------

#[event]
pub struct HubMessageReceived {
    pub kind: u8,
    pub id: [u8; 32],
    pub index: u8,
    pub pid: [u8; 32],
    pub message_id: [u8; 32],
}

#[event]
pub struct GatewaySet {
    pub selector: u64,
    pub gateway: [u8; 32],
}

#[event]
pub struct DuplicateMessage {
    pub id: [u8; 32],
}

#[event]
pub struct NoteOpened {
    pub pid: [u8; 32],
    pub price: u64,
    pub cap: u64,
    pub closes_at: i64,
}

#[event]
pub struct CancelSent {
    pub id: [u8; 32],
    pub pid: [u8; 32],
    pub holder: Pubkey,
    pub message_id: [u8; 32],
}

#[event]
pub struct Subscribed {
    pub id: [u8; 32],
    pub pid: [u8; 32],
    pub holder: Pubkey,
    pub units: u64,
    pub cash: u64,
    pub nonce: u64,
    pub message_id: [u8; 32],
}

#[event]
pub struct SubscriptionAnswered {
    pub id: [u8; 32],
    pub pid: [u8; 32],
    pub holder: Pubkey,
    pub units: u64,
    pub cash: u64,
    pub confirmed: bool,
}

#[event]
pub struct ProceedsPaid {
    pub id: [u8; 32],
    pub pid: [u8; 32],
    pub to: Pubkey,
    pub amount: u64,
}

#[event]
pub struct Claimed {
    pub id: [u8; 32],
    pub pid: [u8; 32],
    pub holder: Pubkey,
    pub asset: u8,
    pub home_address: [u8; 20],
    pub message_id: [u8; 32],
}

#[error_code]
pub enum AccessError {
    #[msg("Only the owner")]
    OnlyOwner,
    #[msg("Only the verifier")]
    OnlyVerifier,
    #[msg("Bad inputs")]
    BadInputs,
    #[msg("Subscriptions are paused")]
    Paused,
    #[msg("This wallet is not verified")]
    NotVerified,
    #[msg("The note is not open here")]
    NotOpen,
    #[msg("More units than are left here")]
    OverCap,
    #[msg("A mint with a transfer fee or a transfer hook cannot be used")]
    UnsupportedMint,
    #[msg("The program received a different amount")]
    TransferMismatch,
    #[msg("The CCIP fee is above the maximum given")]
    FeeAboveMax,
    #[msg("The router accounts do not include the program's sender address")]
    SenderMissing,
    #[msg("Not from the home gateway through its off-ramp")]
    UnknownSender,
    #[msg("Not a message for a spoke")]
    WrongKind,
    #[msg("Malformed message")]
    BadMessage,
    #[msg("The inbox is full: apply a message first")]
    InboxFull,
    #[msg("No open message of this kind at this index")]
    NotInInbox,
    #[msg("An account does not match the message")]
    WrongAccount,
    #[msg("More than the note's proceeds here")]
    AboveProceeds,
    #[msg("This subscription is not waiting for an answer")]
    NotPending,
    #[msg("Too early to cancel: the answer may still be on its way")]
    TooEarly,
    #[msg("This wallet holds no units of the note")]
    NoUnits,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_round_trip_matches_abi_layout() {
        let mut b = [0u8; 32];
        b[31] = 9;
        let d = encode_message(KIND_SUBSCRIBED, &[7; 32], &[8; 32], &[1; 32], 500, 3, &b);
        assert_eq!(d.len(), 224);
        assert_eq!(d[31], 32);
        assert_eq!(&d[152..160], &500u64.to_be_bytes());
        assert_eq!(&d[184..192], &3u64.to_be_bytes());
        let m = decode_message(&d).unwrap();
        assert_eq!((m.kind, m.id, m.account, m.pid, m.amount, m.a), (32, [7; 32], [8; 32], [1; 32], 500, 3));
        assert_eq!(m.b_u64().unwrap(), 9);
    }

    /// The same bytes the hub writes and reads (packages/evm-engine/test/NoteHub.t.sol: the same vector).
    #[test]
    fn message_bytes_match_the_hub() {
        let mut b = [0u8; 32];
        b[12..].copy_from_slice(&[0xAB; 20]);
        let mut pid = [0u8; 32];
        pid[31] = 42;
        let d = encode_message(KIND_CLAIM, &[0x11; 32], &[0x22; 32], &pid, 60, 3, &b);
        let want = "67f9155f948e012959f7e23ff30d118e4b84a6855d389bda58e412d9602d9d42";
        let got: String = keccak::hash(&d).to_bytes().iter().map(|x| format!("{x:02x}")).collect();
        assert_eq!(got, want);
    }

    #[test]
    fn the_first_home_keeps_its_addresses() {
        assert!(home_tag(7, 7).is_empty());
        assert_eq!(home_tag(7, 9), 9u64.to_le_bytes().to_vec());
        let pid = [3u8; 32];
        let old = Pubkey::find_program_address(&[NOTE_SEED, pid.as_ref()], &crate::ID);
        let new = Pubkey::find_program_address(&[NOTE_SEED, home_tag(7, 7).as_slice(), pid.as_ref()], &crate::ID);
        assert_eq!(old, new);
        let other = Pubkey::find_program_address(&[NOTE_SEED, home_tag(7, 9).as_slice(), pid.as_ref()], &crate::ID);
        assert_ne!(old, other);
    }

    #[test]
    fn decode_refuses_bad_payloads() {
        let ok = encode_message(KIND_OPEN, &[1; 32], &[0; 32], &[3; 32], 1, 2, &[0; 32]);
        assert!(decode_message(&ok[..223]).is_err());
        let mut big = ok.clone();
        big[151] = 1; // amount above u64
        assert!(decode_message(&big).is_err());
        let mut big_a = ok.clone();
        big_a[183] = 1;
        assert!(decode_message(&big_a).is_err());
        let mut kind = ok.clone();
        kind[0] = 1;
        assert!(decode_message(&kind).is_err());
        let mut m = decode_message(&ok).unwrap();
        m.b[0] = 1;
        assert!(m.b_u64().is_err());
    }

    #[test]
    fn ids_carry_the_nonce_and_differ_by_purpose() {
        let a = make_id(b"sub", 5);
        let b = make_id(b"claim", 5);
        assert_ne!(a, b);
        assert_eq!(&a[24..], &5u64.to_be_bytes());
        assert_eq!(a[..24], make_id(b"sub", 6)[..24]);
    }
}
