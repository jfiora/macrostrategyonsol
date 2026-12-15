import { getAddMemoInstruction } from '@solana-program/memo'
import {
  compileTransaction,
  createTransactionMessage,
  getBase58Decoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageEncoder,
  compileTransactionMessage,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstruction,
  type Transaction,
  type TransactionMessageBytesBase64,
} from '@solana/kit'
import type { Account } from '@wallet-ui/react-native-kit'

import type { SolanaClient } from '@/features/cluster/data-access/create-solana-client'
import { assertCanPayTransactionFee } from './assert-can-pay-transaction-fee'

function isUnsupportedSignOnlyError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase()
  return msg.includes('not supported') || msg.includes('method not found') || msg.includes('-32601')
}

/**
 * Builds a legacy 1-instruction Memo transaction, verifies balance vs fee,
 * asks the MWA wallet to sign via `signTransactions` (avoiding Phantom Android's
 * internal RPC simulation hang on Devnet), and broadcasts directly to the
 * configured Devnet RPC. Falls back to `signAndSendTransactions` only if a
 * wallet explicitly does not support `signTransactions`.
 */
export async function executeWalletSignAndSendTransaction({
  account,
  client,
  text,
  signTransactions,
  signAndSendTransactions,
}: {
  account: Account
  client: SolanaClient
  text: string
  signTransactions: <T extends Transaction | Transaction[]>(transaction: T) => Promise<T>
  signAndSendTransactions?: (transaction: Transaction, minContextSlot: bigint) => Promise<Uint8Array>
}) {
  const {
    context: { slot: minContextSlot },
    value: latestBlockhash,
  } = await client.rpc.getLatestBlockhash({ commitment: 'confirmed' }).send()

  const message = pipe(
    createTransactionMessage({ version: 'legacy' }),
    (tx) => setTransactionMessageFeePayer(account.address, tx),
    (tx) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, tx),
    (tx) => appendTransactionMessageInstruction(getAddMemoInstruction({ memo: text }), tx),
  )

  const compiledMessage = compileTransactionMessage(message)
  const encodedMessage = getCompiledTransactionMessageEncoder().encode(compiledMessage)
  const [{ value: balance }, { value: fee }] = await Promise.all([
    client.rpc.getBalance(account.address, { commitment: 'confirmed' }).send(),
    client.rpc
      .getFeeForMessage(getBase64Decoder().decode(encodedMessage) as TransactionMessageBytesBase64, {
        commitment: 'confirmed',
      })
      .send(),
  ])

  assertCanPayTransactionFee({ balance, fee })

  const compiledTx = compileTransaction(message)

  try {
    const signedTx = await signTransactions(compiledTx)
    const wireBase64 = getBase64EncodedWireTransaction(signedTx)
    const signature = await client.rpc
      .sendTransaction(wireBase64, {
        encoding: 'base64',
        preflightCommitment: 'confirmed',
      })
      .send()

    if (!signature) {
      throw new Error('Transaction submitted but no signature was returned by Devnet RPC.')
    }
    return String(signature)
  } catch (err) {
    if (signAndSendTransactions && isUnsupportedSignOnlyError(err)) {
      const sigBytes = await signAndSendTransactions(compiledTx, minContextSlot)
      const sig = getBase58Decoder().decode(sigBytes)
      if (!sig) {
        throw new Error('Transaction submitted but no signature was returned by the wallet adapter.')
      }
      return sig
    }
    throw err
  }
}
