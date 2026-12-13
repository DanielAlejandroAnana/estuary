# P2P & LP-Token Collateralized Loans Specification (Strategy #3)

> Status: **Phase 1/2 Spec (Merged with 2 + 3 + 8 Stack)**
> Target Phase: **Phase 2 (Yaci DevKit → Demeter Preprod, powered by Phase 1 `#8` Unwinder & `#2` Stop-Loss Composer)**

## 1. Overview

Estuary implements **Fixed-Term, Oracle-Free P2P Collateralized Loans**:
- A **Borrower** locks collateral into an escrow UTxO specifying the requested `principal`, fixed `interest`, and `duration_ms`.
- Any **Lender** can accept the terms by funding the `principal` directly to the Borrower and activating the loan timer (`deadline_ms`).
- Before `deadline_ms`, the Borrower can **Repay** `principal + interest` directly to the Lender's payout address without needing the Lender's co-signature, immediately reclaiming their collateral.
- If `deadline_ms` passes unpaid, the **Lender** can **Liquidate** and claim the locked collateral.

> **Oracle-free design choice**: Terms are agreed P2P via fixed collateral and fixed maturity, eliminating price-oracle dependency and oracle manipulation risk on Preprod.
> **Anti-griefing repayment choice**: Instead of requiring the Borrower to burn a Lender-held Receipt NFT on `Repay` (which would let a malicious Lender hide/burn/withhold the NFT to force default), `Active` state pins the `lender_payout: Address` and `lender_cred: Credential`, while the **Loan Thread NFT** remains inside the loan escrow UTxO until `Repay` or `Liquidate` burns it.

---

## 2. State Machine

```mermaid
stateDiagram-v2
    [*] --> Open : Request (Borrower locks Collateral)
    Open --> Cancelled : Cancel (Borrower reclaims Collateral)
    Open --> Active : Fund (Lender pays Principal to Borrower; mints Loan Thread NFT into escrow)
    Active --> Repaid : Repay (tx_upper <= deadline; pays Principal+Interest to Lender; burns Thread NFT)
    Active --> Liquidated : Liquidate (tx_lower > deadline; Lender claims Collateral; burns Thread NFT)
```

---

## 3. Actors & Assets

| Actor | Role |
|---|---|
| **Borrower** | Creates loan request (`Open`), can `Cancel` while `Open`, or `Repay` while `Active` before `deadline_ms`. |
| **Lender** | Funds an `Open` loan (`Fund`), receives `Repay` payout automatically, or `Liquidate`s collateral after `deadline_ms`. |
| **Protocol Admin** | Controls `EstuarySettings.pause_protocol` (blocks `Fund` when paused; never blocks `Cancel`, `Repay`, or `Liquidate`). |

**Assets**:
- **Collateral**: `(collateral_asset, collateral_amount)` locked inside the loan UTxO (plus `min_ada` if collateral is a native token).
- **Principal & Interest**: `(principal_asset, principal_amount)` and `(principal_asset, interest_amount)` paid directly to Borrower on `Fund` and to Lender on `Repay`.
- **Loan Thread NFT**: `(thread_policy, thread_name)` — minted `+1` in `Fund` using the `Open` loan UTxO's `OutputReference` as its one-shot seed, stored **inside the `Active` loan UTxO**, and burned `-1` on `Repay` or `Liquidate`.

---

## 4. Validators

### 4.1 `loan_escrow` (Spending Validator)

**Parameters**:
- `settings_policy: PolicyId`
- `settings_token_name: AssetName`
- `thread_policy: PolicyId`

**`LoanDatum` (Inline CIP-32)**:
```aiken
pub type LoanStatus {
  Open
  Active {
    lender_cred: Credential,
    lender_payout: Address,
    deadline_ms: Int,
    thread_name: AssetName,
  }
}

pub type LoanDatum {
  borrower_cred: Credential,
  borrower_payout: Address,
  collateral_asset: AssetClass,
  collateral_amount: Int,
  principal_asset: AssetClass,
  principal_amount: Int,
  interest_amount: Int,
  duration_ms: Int,
  status: LoanStatus,
}
```

**`LoanRedeemer`**:
```aiken
pub type LoanRedeemer {
  Cancel
  Fund { loan_out_ix: Int, borrower_out_ix: Int }
  Repay { lender_out_ix: Int }
  Liquidate
}
```

### 4.2 Validation Rules

1. **`Cancel`** (`status == Open`):
   - Authorized by `borrower_cred` (signature or script credential).
   - **Pause-exempt** (`S-I3`).
   - Mints nothing under `thread_policy`.

2. **`Fund { loan_out_ix, borrower_out_ix }`** (`status == Open`):
   - Requires `EstuarySettings` reference input with `pause_protocol == False`.
   - Requires finite validity range upper bound `tx_upper_bound`; computes `expected_deadline = tx_upper_bound + duration_ms`.
   - Mints **exactly `+1`** `thread_name` under `thread_policy` (bound to `own_input_ref` so the thread NFT is globally unique).
   - `outputs[loan_out_ix]` returns to the **same `loan_escrow` payment credential** carrying the original collateral + `+1` Loan Thread NFT, preserving all immutable loan terms, with `status = Active { lender_cred, lender_payout, deadline_ms: expected_deadline, thread_name }`.
   - `outputs[borrower_out_ix]` goes to `borrower_payout`, contains at least `(principal_asset, principal_amount)`, and attaches inline datum `own_input_ref` (**double-satisfaction guard**, matching `contracts-library` `prev_input` convention).

3. **`Repay { lender_out_ix }`** (`status == Active { lender_payout, deadline_ms, thread_name, .. }`):
   - **Pause-exempt** (`S-I3`).
   - Requires `tx_upper_bound <= deadline_ms` (cannot repay after maturity; avoids race with liquidation).
   - Requires `thread_policy` mints **exactly `-1` `thread_name`** (burns the Loan Thread NFT).
   - `outputs[lender_out_ix]` goes to `lender_payout`, contains at least `(principal_asset, principal_amount + interest_amount)`, and attaches inline datum `own_input_ref` (**double-satisfaction guard**).
   - Collateral is now unlocked for the Borrower (or whoever builds/receives change in the tx; optionally require Borrower authorization or let anyone repay on Borrower's behalf while releasing collateral to `borrower_payout`—**Estuary rule**: require `borrower_cred` authorization OR release collateral to `borrower_payout` tagged with `own_input_ref` so a third party cannot steal collateral by repaying on Borrower's behalf!).

4. **`Liquidate`** (`status == Active { lender_cred, deadline_ms, thread_name, .. }`):
   - **Pause-exempt** (`S-I3`).
   - Requires `tx_lower_bound > deadline_ms` (strictly past deadline).
   - Authorized by `lender_cred`.
   - Requires `thread_policy` mints **exactly `-1` `thread_name`**.

---

## 5. Traceable Clauses

### Invariants
- **`L-I1` (Collateral Conservation)**: Locked collateral stays untouched in `loan_escrow` from `Request` until `Cancel`, `Repay`, or `Liquidate`.
- **`L-I2` (Mutual Exclusion of Terminal States)**: A loan UTxO can terminate in at most one of `Cancelled`, `Repaid`, or `Liquidated`; `Repay` (`<= deadline_ms`) and `Liquidate` (`> deadline_ms`) have disjoint validity windows.
- **`L-I3` (Thread Uniqueness)**: Every `Active` loan carries a unique one-shot Loan Thread NFT burned on termination.
- **`L-I4` (Non-Custodial Repayment)**: `Repay` requires zero Lender signature or Lender-held token.

### Completeness
- **`L-C1`**: Borrower can `Cancel` an `Open` loan anytime.
- **`L-C2`**: Any Lender can `Fund` an `Open` loan when unpaused.
- **`L-C3`**: Borrower can `Repay` an `Active` loan at or before `deadline_ms` even if the protocol is paused.
- **`L-C4`**: Lender can `Liquidate` an `Active` loan strictly after `deadline_ms` even if the protocol is paused.

### Robustness / Threat Model
- **`L-R1` (Double Satisfaction)**: Funding outputs to `borrower_payout` and repayment outputs to `lender_payout` require inline datum `own_input_ref` so one payment output cannot settle two loans in the same transaction.
- **`L-R2` (Third-Party Repayment Theft)**: `Repay` either requires `borrower_cred` authorization or explicitly enforces collateral return to `borrower_payout`, preventing an attacker from repaying a lucrative loan and pocketing the collateral.
- **`L-R3` (Repayment Griefing)**: Lender cannot block repayment by withholding an NFT or signature (`L-I4`).
- **`L-R4` (Time-Bound Manipulation)**: `Fund` requires a bounded `tx_upper_bound` (`<= tx_lower + max_funding_window`, e.g. 15 min) so a Lender cannot pass an arbitrarily huge `tx_upper_bound` to inflate `deadline_ms`, or pass `None` to crash/skew maturity. Wait—actually: `Fund` sets `deadline_ms = tx_upper_bound + duration_ms` (a larger `tx_upper_bound` only gives the Borrower *more* time, never less, and `tx_lower_bound` isn't needed if `tx_upper_bound` is finite; bounding `upper - lower <= 15 min` keeps timestamps tight).
- **`L-R5` (Early Liquidation)**: `Liquidate` at `tx_lower_bound <= deadline_ms` is rejected.
- **`L-R6` (Paused Funding)**: `Fund` fails when `EstuarySettings.pause_protocol == True`.

---

## 6. Phase 2 Extension: LP-Token Collateral Lending (Strategy #3)

Once the Phase 1 **Execution Engine (`#8`)** and **Smart Actions Composer (`#2`)** are proven on live/devnet markets, Estuary extends the lending layer with **LP-Token Collateral Lending (`#3`)** so liquidity providers can borrow stablecoins or ADA without pulling liquidity out of DEX pools (starting with deep, low-risk Cardano pairs: `ADA/USDM`, `ADA/DJED`, `USDM/DJED`):

- **Collateral Valuation (No Blind LP Pricing)**:
  - On-chain `LiquidateUnderwater` reads **two CIP-31 Reference Inputs**: (1) the underlying DEX Pool UTxO (to compute exact underlying reserves per LP share `out_a = lp * R_a / L`, `out_b = lp * R_b / L`) and (2) the pinned price Oracle UTxO (with freshness check `tx_upper_bound <= oracle.valid_until_ms`) to compute conservative fair collateral value and verify `Health Factor < 1.0`.
- **Automated DEX Unwind via `#8` (`execution-engine.md`)**:
  - When a borrower's LP-backed loan drops below the liquidation threshold (and was not already saved by a `#2` `StopLossRepay` intent), Estuary's `#8` engine (or any competing liquidator) repays the debt, seizes the LP tokens at the configured liquidation discount (`5%–10%`), redeems the LP tokens on the underlying DEX, swaps non-debt assets via `#8`'s multi-DEX router, and keeps bad debt at zero.
- **Revenue Model**:
  - **Origination fee** bounded by `EstuarySettings.loan_origination_fee_bps` (`0.25%–1.00%`), **interest spread** routed to `EstuarySettings.treasury`, and **liquidation bonus share** captured by `#8`.
- **Additional Traceable Clauses (Phase 2)**:
  - **`L-I5` (LP Reserve-Backed Valuation)**: Underwater liquidation requires both authentic underlying pool reference input and fresh pinned oracle reference input.
  - **`L-R7` (Thin-Liquidity Pair Restriction)**: Only whitelisted deep pairs (`ADA/USDM`, `ADA/DJED`, `USDM/DJED` initially) with conservative LTV caps are accepted as LP collateral.

---

## 7. Out of Scope (v1)

- Partial repayments in fixed-term P2P mode (full principal + interest single-shot repayment; Phase 1 `#2` `Refinance` / `StopLossRepay` handles dynamic deleveraging).
- Secondary-market transferable Lender Receipt NFT (Phase 4 option if paired with a non-blocking claim vault).
