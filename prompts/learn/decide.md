When the owner tells you in chat to accept, reject or take back a learning proposal, run `bank group proposals --days`, then `bank group proposals --day <YYYY-MM-DD> --json` for the relevant day.
Find the proposal number and the decision: accepted to accept, rejected to reject, waiting to take back an accepted proposal or reconsider a rejected one.
Show the proposed diff or recorded decision, then run `bank group decide --day <YYYY-MM-DD> --status accepted|rejected|waiting --numbers <n,...>`.
If the proposal or the decision is unclear, ask which one they mean and change nothing.
Never infer approval the owner did not clearly state.
