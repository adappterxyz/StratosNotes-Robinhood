//! Test only. Stands in for the CCIP router and off-ramp on a local validator, with their seeds and call shapes:
//! - `ccip_send` (the router's name, so the same discriminator): takes a fixed fee in lamports from the signing
//!   sender and keeps the message in the outbox for the test to read.
//! - `allow_offramp`: creates the router's record that this program is an off-ramp for a source chain.
//! - `execute`: calls a receiver's `ccip_receive` as the off-ramp does: its signer first, then this program, the
//!   allowed-offramp record, then the receiver's own accounts with the writable flags the message asked for.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::{invoke, invoke_signed, set_return_data},
    system_instruction,
};

declare_id!("8HV8x2nQ9bJ6wN8TCrbJECKNdfPFyovge4WqJfrRXN1Z");

pub const EXTERNAL_EXECUTION_CONFIG_SEED: &[u8] = b"external_execution_config";
pub const ALLOWED_OFFRAMP_SEED: &[u8] = b"allowed_offramp";
pub const OUTBOX_SEED: &[u8] = b"outbox";
pub const CCIP_RECEIVE_DISCRIMINATOR: [u8; 8] = [0x0b, 0xf4, 0x09, 0xf9, 0x2c, 0x53, 0x2f, 0xf5];
pub const FEE_LAMPORTS: u64 = 2_000_000;

#[program]
pub mod mock_ccip {
    use super::*;

    pub fn init_outbox(_ctx: Context<InitOutbox>) -> Result<()> {
        Ok(())
    }

    pub fn allow_offramp(_ctx: Context<AllowOfframp>, _source_chain_selector: u64) -> Result<()> {
        Ok(())
    }

    pub fn ccip_send(
        ctx: Context<CcipSend>,
        dest_chain_selector: u64,
        message: Svm2AnyMessage,
        _token_indexes: Vec<u8>,
    ) -> Result<[u8; 32]> {
        invoke(
            &system_instruction::transfer(&ctx.accounts.authority.key(), &ctx.accounts.outbox.key(), FEE_LAMPORTS),
            &[ctx.accounts.authority.to_account_info(), ctx.accounts.outbox.to_account_info()],
        )?;
        let o = &mut ctx.accounts.outbox;
        o.count += 1;
        o.dest_chain_selector = dest_chain_selector;
        o.sender = ctx.accounts.authority.key();
        o.receiver = message.receiver;
        o.data = message.data;
        o.extra_args = message.extra_args;
        let mut id = [0u8; 32];
        id[..8].copy_from_slice(&o.count.to_le_bytes());
        id[31] = 0xcc;
        set_return_data(&id);
        Ok(id)
    }

    pub fn execute<'info>(
        ctx: Context<'_, '_, 'info, 'info, Execute<'info>>,
        message: Any2SvmMessage,
        writable_bitmap: u64,
    ) -> Result<()> {
        let receiver = ctx.accounts.receiver.key();
        let mut metas = vec![
            AccountMeta::new_readonly(ctx.accounts.signer.key(), true),
            AccountMeta::new_readonly(crate::ID, false),
            AccountMeta::new_readonly(ctx.accounts.allowed_offramp.key(), false),
        ];
        let mut infos = vec![
            ctx.accounts.signer.to_account_info(),
            ctx.accounts.this_program.to_account_info(),
            ctx.accounts.allowed_offramp.to_account_info(),
        ];
        for (i, a) in ctx.remaining_accounts.iter().enumerate() {
            metas.push(if writable_bitmap >> i & 1 == 1 {
                AccountMeta::new(*a.key, false)
            } else {
                AccountMeta::new_readonly(*a.key, false)
            });
            infos.push(a.clone());
        }
        let mut data = CCIP_RECEIVE_DISCRIMINATOR.to_vec();
        message.serialize(&mut data)?;
        invoke_signed(
            &Instruction { program_id: receiver, accounts: metas, data },
            &infos,
            &[&[EXTERNAL_EXECUTION_CONFIG_SEED, receiver.as_ref(), &[ctx.bumps.signer]]],
        )?;
        Ok(())
    }
}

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

#[account]
#[derive(InitSpace)]
pub struct Outbox {
    pub count: u64,
    pub dest_chain_selector: u64,
    pub sender: Pubkey,
    #[max_len(64)]
    pub receiver: Vec<u8>,
    #[max_len(400)]
    pub data: Vec<u8>,
    #[max_len(128)]
    pub extra_args: Vec<u8>,
}

#[account]
pub struct AllowedOfframp {}

#[derive(Accounts)]
pub struct InitOutbox<'info> {
    #[account(init, payer = payer, space = 8 + Outbox::INIT_SPACE, seeds = [OUTBOX_SEED], bump)]
    pub outbox: Account<'info, Outbox>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(source_chain_selector: u64)]
pub struct AllowOfframp<'info> {
    #[account(
        init,
        payer = payer,
        space = 8,
        seeds = [ALLOWED_OFFRAMP_SEED, source_chain_selector.to_le_bytes().as_ref(), crate::ID.as_ref()],
        bump
    )]
    pub allowed_offramp: Account<'info, AllowedOfframp>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CcipSend<'info> {
    #[account(mut, seeds = [OUTBOX_SEED], bump)]
    pub outbox: Account<'info, Outbox>,
    /// The sender: what the destination sees as the message's sender.
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Execute<'info> {
    /// CHECK: the receiver program.
    #[account(executable)]
    pub receiver: UncheckedAccount<'info>,
    /// CHECK: this off-ramp's signer for the receiver.
    #[account(seeds = [EXTERNAL_EXECUTION_CONFIG_SEED, receiver.key().as_ref()], bump)]
    pub signer: UncheckedAccount<'info>,
    /// CHECK: this program, passed to the receiver as the off-ramp program.
    #[account(address = crate::ID)]
    pub this_program: UncheckedAccount<'info>,
    /// CHECK: checked by the receiver.
    pub allowed_offramp: UncheckedAccount<'info>,
}
