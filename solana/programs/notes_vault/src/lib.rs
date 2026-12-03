//! notes_vault: collateral that stays on Solana for a note on another chain (docs/SOLANA.md, part 1).
//!
//! An issuer locks a token (an xStock, USDC) here; the vault tells the note's home chain over Chainlink CCIP and
//! the home gateway (HomeGatewayV3) mints a receipt the note can hold. When the home chain lets the collateral go
//! (back to the issuer, or to holders after a default), it sends a RELEASE and the vault pays the token out on
//! Solana.
//!
//! - `lock`: move tokens into the vault and send LOCKED to the home gateway. The message is sent by the
//!   `ccip_sender` address of this program, which is what the gateway accepts messages from.
//! - `ccip_receive`: called by the CCIP off-ramp with a RELEASE from the home gateway. A message to Solana names
//!   its accounts in advance and may not create any, so the release is only written to the inbox.
//! - `settle`: anyone pays an inbox entry out to its recipient's token account (created if missing, at the
//!   caller's cost).
//!
//! Message bytes are the gateway's (MessagesV3.sol): five 32-byte words, big-endian:
//! kind (1 LOCKED, 2 RELEASE), id, account, token, amount.
//!
//! Trust: a RELEASE is accepted only through the router's off-ramp for the home chain and only from the home
//! gateway. Each id is written once while it is in the inbox, on top of CCIP executing a message once. The owner
//! sets the home gateway, the tokens and the pause; it cannot move locked tokens.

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

declare_id!("7sMtYjq1ftNAWJKp524LYhUJsyjNyrb6dGtENyn6KHPY");

pub const STATE_SEED: &[u8] = b"state";
pub const INBOX_SEED: &[u8] = b"inbox";
pub const TOKEN_SEED: &[u8] = b"token";
/// Owns the vault's token accounts.
pub const VAULT_SEED: &[u8] = b"vault";
/// Signs `ccip_send`: the address the home gateway sees as the sender. Holds only lamports (the CCIP fee passes
/// through it).
pub const CCIP_SENDER_SEED: &[u8] = b"ccip_sender";
/// CCIP's seeds (router and off-ramp programs).
pub const EXTERNAL_EXECUTION_CONFIG_SEED: &[u8] = b"external_execution_config";
pub const ALLOWED_OFFRAMP_SEED: &[u8] = b"allowed_offramp";

/// Anchor's discriminator of the router's `ccip_send`.
pub const CCIP_SEND_DISCRIMINATOR: [u8; 8] = [108, 216, 134, 191, 249, 234, 33, 84];

pub const KIND_LOCKED: u8 = 1;
pub const KIND_RELEASE: u8 = 2;
pub const MESSAGE_LEN: usize = 160;
/// Releases the inbox holds at once. A full inbox refuses the next release until one is settled; the message
/// stays executable.
pub const INBOX_CAPACITY: usize = 32;
pub const MAX_EXTRA_ARGS: usize = 64;

#[program]
pub mod notes_vault {
    use super::*;

    /// Create the state and the inbox, and fund the sender address with its rent minimum.
    /// `home_gateway`: the gateway's address on the home chain, 20 bytes left-padded to 32.
    /// `extra_args`: CCIP extra args for messages to the home chain (tag + gas limit, out-of-order on).
    pub fn initialize(
        ctx: Context<Initialize>,
        router: Pubkey,
        home_selector: u64,
        home_gateway: [u8; 32],
        extra_args: Vec<u8>,
    ) -> Result<()> {
        require!(extra_args.len() <= MAX_EXTRA_ARGS, VaultError::BadInputs);
        require!(
            router != Pubkey::default() && home_selector != 0 && is_evm_address(&home_gateway),
            VaultError::BadInputs
        );
        let s = &mut ctx.accounts.state;
        s.owner = ctx.accounts.authority.key();
        s.router = router;
        s.home_selector = home_selector;
        s.home_gateway = home_gateway;
        s.extra_args = extra_args;
        s.sender_bump = ctx.bumps.ccip_sender;
        s.vault_bump = ctx.bumps.vault;
        // The sender must stay rent-exempt between sends.
        let floor = Rent::get()?.minimum_balance(0);
        invoke(
            &system_instruction::transfer(&ctx.accounts.authority.key(), &ctx.accounts.ccip_sender.key(), floor),
            &[ctx.accounts.authority.to_account_info(), ctx.accounts.ccip_sender.to_account_info()],
        )?;
        Ok(())
    }

    /// Owner: point the vault at a router, home chain and gateway, and set the extra args.
    pub fn set_home(
        ctx: Context<OwnerOnly>,
        router: Pubkey,
        home_selector: u64,
        home_gateway: [u8; 32],
        extra_args: Vec<u8>,
    ) -> Result<()> {
        require!(extra_args.len() <= MAX_EXTRA_ARGS, VaultError::BadInputs);
        require!(
            router != Pubkey::default() && home_selector != 0 && is_evm_address(&home_gateway),
            VaultError::BadInputs
        );
        let s = &mut ctx.accounts.state;
        s.router = router;
        s.home_selector = home_selector;
        s.home_gateway = home_gateway;
        s.extra_args = extra_args;
        Ok(())
    }

    /// Owner: stop or resume new locks. Releases and settlement are never paused.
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

    /// Owner: allow or stop locking a token. A mint that charges a transfer fee or runs a transfer hook is
    /// refused: the vault could not back the receipts exactly.
    pub fn set_token(ctx: Context<SetToken>, allowed: bool) -> Result<()> {
        if allowed {
            check_mint(&ctx.accounts.mint.to_account_info())?;
        }
        let t = &mut ctx.accounts.token_config;
        t.mint = ctx.accounts.mint.key();
        t.allowed = allowed;
        Ok(())
    }

    /// Lock `amount` of the mint in the vault; `beneficiary` (an address of the home chain) receives the receipts
    /// there. The CCIP fee is paid in SOL: at most `max_fee` lamports leave the caller, and what the router does
    /// not take comes back. Remaining accounts: the router's `ccip_send` accounts, in its order (the vault's
    /// sender address among them).
    pub fn lock<'info>(
        ctx: Context<'_, '_, 'info, 'info, Lock<'info>>,
        amount: u64,
        beneficiary: [u8; 20],
        max_fee: u64,
    ) -> Result<()> {
        let state = &ctx.accounts.state;
        require!(!state.paused, VaultError::Paused);
        require!(ctx.accounts.token_config.allowed, VaultError::TokenNotAllowed);
        require!(amount > 0 && beneficiary != [0u8; 20], VaultError::BadInputs);
        check_mint(&ctx.accounts.mint.to_account_info())?;

        // Exact amounts only.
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
            amount,
            ctx.accounts.mint.decimals,
        )?;
        ctx.accounts.vault_token.reload()?;
        require!(ctx.accounts.vault_token.amount - before == amount, VaultError::TransferMismatch);

        let nonce = state.locks + 1;
        let lock_id = keccak::hashv(&[b"lock", crate::ID.as_ref(), &nonce.to_le_bytes()]).to_bytes();
        let mut account = [0u8; 32];
        account[12..].copy_from_slice(&beneficiary);
        let data = encode_message(KIND_LOCKED, &lock_id, &account, &ctx.accounts.mint.key().to_bytes(), amount);

        // The fee passes through the sender address: in before the send, the rest back after it.
        let sender = ctx.accounts.ccip_sender.to_account_info();
        let floor = Rent::get()?.minimum_balance(0);
        invoke(
            &system_instruction::transfer(&ctx.accounts.user.key(), sender.key, max_fee),
            &[ctx.accounts.user.to_account_info(), sender.clone()],
        )?;

        let mut ix_data = CCIP_SEND_DISCRIMINATOR.to_vec();
        ix_data.extend_from_slice(&state.home_selector.to_le_bytes());
        Svm2AnyMessage {
            receiver: state.home_gateway.to_vec(),
            data,
            token_amounts: vec![],
            fee_token: Pubkey::default(), // native SOL
            extra_args: state.extra_args.clone(),
        }
        .serialize(&mut ix_data)?;
        Vec::<u8>::new().serialize(&mut ix_data)?; // token indexes: no token in the message

        let metas: Vec<AccountMeta> = ctx
            .remaining_accounts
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
        require!(metas.iter().any(|m| m.is_signer), VaultError::SenderMissing);
        invoke_signed(
            &Instruction { program_id: ctx.accounts.router.key(), accounts: metas, data: ix_data },
            ctx.remaining_accounts,
            &[&[CCIP_SENDER_SEED, &[state.sender_bump]]],
        )?;
        let message_id: [u8; 32] = match get_return_data() {
            Some((program, d)) if program == ctx.accounts.router.key() && d.len() == 32 => d.try_into().unwrap(),
            _ => [0u8; 32],
        };

        // The router may take no more than the caller allowed: the sender's reserve is not the caller's to spend.
        require!(sender.lamports() >= floor, VaultError::FeeAboveMax);
        let left = sender.lamports() - floor;
        if left > 0 {
            invoke_signed(
                &system_instruction::transfer(sender.key, &ctx.accounts.user.key(), left),
                &[sender.clone(), ctx.accounts.user.to_account_info()],
                &[&[CCIP_SENDER_SEED, &[state.sender_bump]]],
            )?;
        }

        let state = &mut ctx.accounts.state;
        state.locks = nonce;
        let t = &mut ctx.accounts.token_config;
        t.locked = t.locked.checked_add(amount).ok_or(VaultError::BadInputs)?;
        emit!(Locked {
            lock_id,
            mint: t.mint,
            from: ctx.accounts.user.key(),
            beneficiary,
            amount,
            message_id,
        });
        Ok(())
    }

    /// Called by the CCIP off-ramp. Writes a RELEASE from the home gateway to the inbox.
    pub fn ccip_receive(ctx: Context<CcipReceive>, message: Any2SvmMessage) -> Result<()> {
        let state = &ctx.accounts.state;
        require!(message.source_chain_selector == state.home_selector, VaultError::UnknownSender);
        require!(is_home_gateway(&message.sender, &state.home_gateway), VaultError::UnknownSender);
        let (kind, id, to, mint, amount) = decode_message(&message.data)?;
        require!(kind == KIND_RELEASE, VaultError::WrongKind);

        let inbox = &mut ctx.accounts.inbox;
        if inbox.entries.iter().any(|e| e.id == id) {
            emit!(DuplicateRelease { id });
            return Ok(()); // succeed without effect, so a replay is marked done
        }
        let entry = Entry { id, to: Pubkey::new_from_array(to), mint: Pubkey::new_from_array(mint), amount, settled: false };
        let index = if inbox.entries.len() < INBOX_CAPACITY {
            inbox.entries.push(entry);
            inbox.entries.len() - 1
        } else {
            // Reuse the oldest settled slot, so recent ids stay known for as long as possible.
            let mut found = None;
            for k in 0..INBOX_CAPACITY {
                let i = (inbox.next as usize + k) % INBOX_CAPACITY;
                if inbox.entries[i].settled {
                    found = Some(i);
                    break;
                }
            }
            let i = found.ok_or(VaultError::InboxFull)?;
            inbox.entries[i] = entry;
            inbox.next = ((i + 1) % INBOX_CAPACITY) as u8;
            i
        };
        emit!(ReleaseReceived {
            id,
            index: index as u8,
            to: entry.to,
            mint: entry.mint,
            amount,
            message_id: message.message_id,
        });
        Ok(())
    }

    /// Anyone: pay inbox entry `index` to its recipient's token account.
    pub fn settle(ctx: Context<Settle>, index: u8) -> Result<()> {
        let i = index as usize;
        let inbox = &mut ctx.accounts.inbox;
        require!(i < inbox.entries.len(), VaultError::NotInInbox);
        let e = inbox.entries[i];
        require!(!e.settled, VaultError::NotInInbox);
        require_keys_eq!(e.mint, ctx.accounts.mint.key(), VaultError::WrongAccount);
        require_keys_eq!(e.to, ctx.accounts.recipient.key(), VaultError::WrongAccount);
        inbox.entries[i].settled = true;

        let t = &mut ctx.accounts.token_config;
        t.locked = t.locked.checked_sub(e.amount).ok_or(VaultError::NotLocked)?;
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
        emit!(Released { id: e.id, to: e.to, mint: e.mint, amount: e.amount });
        Ok(())
    }
}

// -------------------------------------------------------------------------------------------------------------
// Messages
// -------------------------------------------------------------------------------------------------------------

/// The router's message (ccip_router::messages::SVM2AnyMessage).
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

/// What the off-ramp hands a receiver (Any2SVMMessage).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct Any2SvmMessage {
    pub message_id: [u8; 32],
    pub source_chain_selector: u64,
    pub sender: Vec<u8>,
    pub data: Vec<u8>,
    pub token_amounts: Vec<SvmTokenAmount>,
}

pub fn encode_message(kind: u8, id: &[u8; 32], account: &[u8; 32], token: &[u8; 32], amount: u64) -> Vec<u8> {
    let mut d = vec![0u8; MESSAGE_LEN];
    d[31] = kind;
    d[32..64].copy_from_slice(id);
    d[64..96].copy_from_slice(account);
    d[96..128].copy_from_slice(token);
    d[152..160].copy_from_slice(&amount.to_be_bytes());
    d
}

#[allow(clippy::type_complexity)]
pub fn decode_message(d: &[u8]) -> Result<(u8, [u8; 32], [u8; 32], [u8; 32], u64)> {
    require!(d.len() == MESSAGE_LEN, VaultError::BadMessage);
    require!(d[..31].iter().all(|b| *b == 0), VaultError::BadMessage);
    // A Solana amount fits 8 bytes.
    require!(d[128..152].iter().all(|b| *b == 0), VaultError::BadMessage);
    let id: [u8; 32] = d[32..64].try_into().unwrap();
    let account: [u8; 32] = d[64..96].try_into().unwrap();
    let token: [u8; 32] = d[96..128].try_into().unwrap();
    let amount = u64::from_be_bytes(d[152..160].try_into().unwrap());
    require!(account != [0u8; 32] && token != [0u8; 32] && amount > 0, VaultError::BadMessage);
    Ok((d[31], id, account, token, amount))
}

fn is_evm_address(a: &[u8; 32]) -> bool {
    a[..12].iter().all(|b| *b == 0) && a[12..].iter().any(|b| *b != 0)
}

/// An EVM sender reaches a receiver as its 20 bytes or left-padded to 32.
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
    require!(m.get_extension::<TransferFeeConfig>().is_err(), VaultError::UnsupportedMint);
    if let Ok(hook) = m.get_extension::<TransferHook>() {
        require!(Option::<Pubkey>::from(hook.program_id).is_none(), VaultError::UnsupportedMint);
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
    /// The CCIP router program.
    pub router: Pubkey,
    /// CCIP selector of the note's home chain.
    pub home_selector: u64,
    /// HomeGatewayV3 on the home chain, left-padded.
    pub home_gateway: [u8; 32],
    #[max_len(MAX_EXTRA_ARGS)]
    pub extra_args: Vec<u8>,
    pub paused: bool,
    /// Locks so far (the nonce of the next lock id).
    pub locks: u64,
    pub sender_bump: u8,
    pub vault_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct TokenConfig {
    pub mint: Pubkey,
    pub allowed: bool,
    /// Locked and not yet paid out.
    pub locked: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Debug)]
pub struct Entry {
    pub id: [u8; 32],
    pub to: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub settled: bool,
}

#[account]
#[derive(InitSpace)]
pub struct Inbox {
    /// Where the search for a settled slot to reuse starts.
    pub next: u8,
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
    /// CHECK: owner of the vault's token accounts.
    #[account(seeds = [VAULT_SEED], bump)]
    pub vault: UncheckedAccount<'info>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    #[account(mut, seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(address = state.owner @ VaultError::OnlyOwner)]
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct AcceptOwnership<'info> {
    #[account(mut, seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(address = state.proposed_owner @ VaultError::OnlyOwner)]
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct SetToken<'info> {
    #[account(seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(
        init_if_needed,
        payer = authority,
        space = 8 + TokenConfig::INIT_SPACE,
        seeds = [TOKEN_SEED, mint.key().as_ref()],
        bump
    )]
    pub token_config: Account<'info, TokenConfig>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, address = state.owner @ VaultError::OnlyOwner)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Lock<'info> {
    #[account(mut, seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(mut, seeds = [TOKEN_SEED, mint.key().as_ref()], bump)]
    pub token_config: Account<'info, TokenConfig>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = user, token::token_program = token_program)]
    pub user_token: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = user,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: owner of the vault's token accounts.
    #[account(seeds = [VAULT_SEED], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: the program's sender address.
    #[account(mut, seeds = [CCIP_SENDER_SEED], bump = state.sender_bump)]
    pub ccip_sender: UncheckedAccount<'info>,
    #[account(mut)]
    pub user: Signer<'info>,
    /// CHECK: the CCIP router program.
    #[account(address = state.router @ VaultError::WrongAccount, executable)]
    pub router: UncheckedAccount<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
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
        owner = state.router @ VaultError::UnknownSender,
        seeds = [
            ALLOWED_OFFRAMP_SEED,
            message.source_chain_selector.to_le_bytes().as_ref(),
            offramp_program.key().as_ref()
        ],
        bump,
        seeds::program = state.router,
    )]
    pub allowed_offramp: UncheckedAccount<'info>,
    // From here: the accounts the gateway lists in its extra args (state, then the inbox, writable).
    #[account(seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(mut, seeds = [INBOX_SEED], bump)]
    pub inbox: Account<'info, Inbox>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(seeds = [STATE_SEED], bump)]
    pub state: Account<'info, State>,
    #[account(mut, seeds = [INBOX_SEED], bump)]
    pub inbox: Account<'info, Inbox>,
    #[account(mut, seeds = [TOKEN_SEED, mint.key().as_ref()], bump)]
    pub token_config: Account<'info, TokenConfig>,
    pub mint: InterfaceAccount<'info, Mint>,
    /// CHECK: owner of the vault's token accounts.
    #[account(seeds = [VAULT_SEED], bump = state.vault_bump)]
    pub vault: UncheckedAccount<'info>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = vault,
        associated_token::token_program = token_program
    )]
    pub vault_token: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: the entry's recipient (checked against the inbox).
    pub recipient: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = recipient,
        associated_token::token_program = token_program
    )]
    pub recipient_token: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

// -------------------------------------------------------------------------------------------------------------
// Events and errors
// -------------------------------------------------------------------------------------------------------------

#[event]
pub struct Locked {
    pub lock_id: [u8; 32],
    pub mint: Pubkey,
    pub from: Pubkey,
    pub beneficiary: [u8; 20],
    pub amount: u64,
    pub message_id: [u8; 32],
}

#[event]
pub struct ReleaseReceived {
    pub id: [u8; 32],
    pub index: u8,
    pub to: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub message_id: [u8; 32],
}

#[event]
pub struct DuplicateRelease {
    pub id: [u8; 32],
}

#[event]
pub struct Released {
    pub id: [u8; 32],
    pub to: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
}

#[error_code]
pub enum VaultError {
    #[msg("Only the owner")]
    OnlyOwner,
    #[msg("Bad inputs")]
    BadInputs,
    #[msg("Locking is paused")]
    Paused,
    #[msg("This token cannot be locked")]
    TokenNotAllowed,
    #[msg("A mint with a transfer fee or a transfer hook cannot be locked")]
    UnsupportedMint,
    #[msg("The vault received a different amount")]
    TransferMismatch,
    #[msg("The CCIP fee is above the maximum given")]
    FeeAboveMax,
    #[msg("The router accounts do not include the vault's sender address")]
    SenderMissing,
    #[msg("Not from the home gateway through its off-ramp")]
    UnknownSender,
    #[msg("Not a release")]
    WrongKind,
    #[msg("Malformed message")]
    BadMessage,
    #[msg("The inbox is full: settle a release first")]
    InboxFull,
    #[msg("No unsettled release at this index")]
    NotInInbox,
    #[msg("An account does not match the release")]
    WrongAccount,
    #[msg("More than is locked")]
    NotLocked,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_round_trip_matches_abi_layout() {
        let id = [7u8; 32];
        let mut account = [0u8; 32];
        account[12..].copy_from_slice(&[0xAB; 20]);
        let token = [9u8; 32];
        let d = encode_message(KIND_LOCKED, &id, &account, &token, 500_000_000);
        assert_eq!(d.len(), 160);
        assert_eq!(d[31], 1);
        assert_eq!(&d[152..], &500_000_000u64.to_be_bytes());
        let (kind, i, a, t, amount) = decode_message(&d).unwrap();
        assert_eq!((kind, i, a, t, amount), (1, id, account, token, 500_000_000));
    }

    #[test]
    fn decode_refuses_bad_payloads() {
        let ok = encode_message(KIND_RELEASE, &[1; 32], &[2; 32], &[3; 32], 1);
        assert!(decode_message(&ok[..159]).is_err());
        let mut big = ok.clone();
        big[151] = 1; // amount above u64
        assert!(decode_message(&big).is_err());
        let mut kind = ok.clone();
        kind[0] = 1; // kind above a byte
        assert!(decode_message(&kind).is_err());
        assert!(decode_message(&encode_message(KIND_RELEASE, &[1; 32], &[2; 32], &[3; 32], 0)).is_err());
        assert!(decode_message(&encode_message(KIND_RELEASE, &[1; 32], &[0; 32], &[3; 32], 1)).is_err());
    }

    #[test]
    fn gateway_sender_forms() {
        let mut g = [0u8; 32];
        g[12..].copy_from_slice(&[0x11; 20]);
        assert!(is_evm_address(&g));
        assert!(!is_evm_address(&[0x11; 32]));
        assert!(!is_evm_address(&[0; 32]));
        assert!(is_home_gateway(&g, &g));
        assert!(is_home_gateway(&[0x11; 20], &g));
        assert!(!is_home_gateway(&[0x12; 20], &g));
        assert!(!is_home_gateway(&g[..31], &g));
    }
}
