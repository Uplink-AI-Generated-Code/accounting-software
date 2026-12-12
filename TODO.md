# TODO

- [ ] **HMRC share-matching rules engine.** There is no engine yet for HMRC's
  asset matching rules (same-day, 30-day "bed and breakfast", then Section 104
  pooling). Today stock accounts only use the average-cost method
  (`applyCostBasisLine`), which is not what HMRC requires for capital gains.
  Note that shares held inside an ISA are exempt from CGT, so this mainly
  matters for stock accounts held outside an ISA wrapper.
- [ ] **Get real Stocks & Shares data into the app.** There is hardly any
  stocks & shares data yet. The investment-account code (cost basis,
  portfolio value, ISA lot-tracking, adaptive precision) has had little
  exercise against real trades. Load real data and check the numbers before
  building more on top of it.
