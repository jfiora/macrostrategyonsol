import { getAddMemoInstruction } from '@solana-program/memo'
import {
  appendTransactionMessageInstruction,
  compileTransaction,
  compileTransactionMessage,
  createTransactionMessage,
  getBase58Decoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageEncoder,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Transaction,
  type TransactionMessageBytesBase64,
} from '@solana/kit'
import type { Account } from '@wallet-ui/react-native-kit'
import { AppState } from 'react-native'

import type { SolanaClient } from '@/features/cluster/data-access/create-solana-client'
import { assertCanPayTransactionFee } from './assert-can-pay-transaction-fee'

function isUnsupportedSignOnlyError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase()
  return msg.includes('not supported') || msg.includes('method not found') || msg.includes('-32601')
}

function isTransientNetworkError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase()
  return (
    msg.includes('unknownhostexception') ||
    msg.includes('unable to resolve host') ||
    msg.includes('fetch failed') ||
    msg.includes('network request failed') ||
    msg.includes('socket') ||
    msg.includes('timeout') ||
    msg.includes('econnreset')
  )
}

function isAlreadyProcessedError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase()
  return msg.includes('already been processed') || msg.includes('already processed')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Waits briefly for Android to finish restoring foreground network/DNS after returning from an MWA wallet. */
async function waitForForegroundNetwork(): Promise<void> {
  if (AppState.currentState !== 'active') {
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        sub.remove()
        clearTimeout(timer)
        resolve()
      }
      const sub = AppState.addEventListener('change', (state) => {
        if (state === 'active') done()
      })
      const timer = setTimeout(done, 1500)
    })
  }
  await sleep(350)
}

/**
 * Builds a legacy 1-instruction Memo transaction, verifies balance vs fee,
 * asks the MWA wallet to sign via `signTransactions` (avoiding Phantom Android's
 * internal RPC simulation hang on Devnet), waits for Android foreground network
 * resume, and broadcasts directly to Devnet RPC with automatic retry on transient
 * DNS/network blips.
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

  let signedTx: Transaction
  try {
    signedTx = await signTransactions(compiledTx)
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

  const wireBase64 = getBase64EncodedWireTransaction(signedTx)
  let expectedSig: string | null = null
  try {
    expectedSig = String(getSignatureFromTransaction(signedTx))
  } catch {
    expectedSig = null
  }

  await waitForForegroundNetwork()

  const maxAttempts = 5
  let lastError: unknown = null
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const signature = await client.rpc
        .sendTransaction(wireBase64, {
          encoding: 'base64',
          preflightCommitment: 'confirmed',
        })
        .send()
      if (signature) return String(signature)
      if (expectedSig) return expectedSig
      throw new Error('Transaction submitted but no signature was returned by Devnet RPC.')
    } catch (err) {
      if (expectedSig && isAlreadyProcessedError(err)) {
        return expectedSig
      }
      lastError = err
      if (!isTransientNetworkError(err) || attempt === maxAttempts - 1) {
        break
      }
      await sleep(500 * (attempt + 1))
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Could not broadcast the signed transaction to Solana Devnet. Please try again.')
}
