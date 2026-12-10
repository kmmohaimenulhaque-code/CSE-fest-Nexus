import assert from "node:assert";
import { compileRuleset } from "./src/parser.js";

let n = 0;
function rs(text) {
  return compileRuleset({ version: "T", default: { decision: "APPROVE", reason: "NONE" },
    rules: [{ id: "R1", priority: 1, enabled: true, text }] }).rules[0];
}
function eq(text, when, then, stop) {
  const r = rs(text);
  assert.deepStrictEqual(r.when, when, text);
  if (then) assert.deepStrictEqual(r.then, then, text);
  if (stop !== undefined) assert.strictEqual(r.stop, stop, text);
  n++; console.log("PASS", text.slice(0, 70));
}
const leaf = (fact, op, value) => ({ fact, op, value });

// --- Night 0, R-1 (condition-first) exact form from Rule Language 1.7 ---
eq("If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.",
  { all: [leaf("f.mins_since_sim_swap", "lte", 60), leaf("counterparty.is_new", "eq", true),
    { any: [leaf("event.amount", "gte", 50000), leaf("f.out_count_10m", "gte", 1)] }] },
  { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true }, true);

// --- Night 0, R-2 both rules exact forms ---
{
  const out = compileRuleset({ version: "R-2", default: { decision: "APPROVE", reason: "NONE" }, rules: [
    { id: "R-ATO-02", priority: 10, enabled: true, text: "Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules." },
    { id: "R-ATO-03", priority: 20, enabled: true, text: "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest." },
  ]});
  assert.deepStrictEqual(out.default, { decision: "APPROVE", reason: "NONE" });
  assert.deepStrictEqual(out.rules[0].when, { all: [
    leaf("f.mins_since_sim_swap", "lte", 60), leaf("counterparty.is_new", "eq", true),
    { any: [leaf("event.amount", "gte", 50000), leaf("f.out_count_10m", "gte", 1)] }] });
  assert.deepStrictEqual(out.rules[0].then, { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true });
  assert.strictEqual(out.rules[0].stop, true);
  assert.deepStrictEqual(out.rules[1].when, { all: [
    leaf("f.failed_logins_45m", "gte", 2), leaf("f.mins_since_sim_swap", "lte", 60)] });
  assert.deepStrictEqual(out.rules[1].then, { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false });
  assert.strictEqual(out.rules[1].stop, false);
  n++; console.log("PASS Night 0 R-2 exact");
}

// grouping: both/either nested, all of these with semicolons, any one of these
eq("If both the amount is more than 1000 Taka and either the rail is RTGS or the rail is NPSB, hold it as mule activity, and keep checking the rest.",
  { all: [leaf("event.amount", "gt", 1000), { any: [leaf("event.rail", "eq", "RTGS"), leaf("event.rail", "eq", "NPSB")] }] });
eq("Approve it with no fraud reason when all of these: the amount is less than 500 Taka; the customer is a student; the memo is missing or null. And keep checking the rest.",
  { all: [leaf("event.amount", "lt", 500), leaf("event.customer.segment", "eq", "STUDENT"), leaf("event.memo", "is_missing", null)] },
  { decision: "APPROVE", reason: "NONE", freeze: false }, false);
eq("If any one of these: the amount is at least 90000 Taka, the account balance is less than 100 Taka, the hour in Dhaka is 3 or less, then decline it as a dormant reactivation, and don't check any further rules.",
  { any: [leaf("event.amount", "gte", 90000), leaf("account.balance", "lt", 100), leaf("txn.hour", "lte", 3)] });

// not over a group; neq; is_missing
eq("If it is not the case that both the amount is 10000 Taka or more and the payee is a new payee, approve it with no fraud reason, and keep checking the rest.",
  { not: { all: [leaf("event.amount", "gte", 10000), leaf("counterparty.is_new", "eq", true)] } });
eq('If the merchant category is not equal to "GROCERY", hold it as card testing, and keep checking the rest.',
  leaf("event.merchant.category", "neq", "GROCERY"));
eq('If the memo is something other than "Cash", hold it as mule activity, and keep checking the rest.',
  leaf("event.memo", "neq", "Cash"));

// lists incl. empty and single; contains_any quoted
eq('If the merchant country is one of these: "BD", "IN" or "PK", hold it as card testing, and keep checking the rest.',
  leaf("event.merchant.country", "in", ["BD", "IN", "PK"]));
eq('If the merchant country is none of these: "BD", approve it with no fraud reason, and keep checking the rest.',
  leaf("event.merchant.country", "not_in", ["BD"]));
eq("If the amount is one of an empty list of values, which is never true, decline it as mule activity, and don't check any further rules.",
  leaf("event.amount", "in", []));
eq('If the memo contains any of these, ignoring case: "urgent", "lottery" or "prize", decline it as a social engineering scam, and don\'t check any further rules.',
  leaf("event.memo", "contains_any", ["urgent", "lottery", "prize"]));
eq("If all of an empty list of conditions are met, which is always true, approve it with no fraud reason, and keep checking the rest.",
  { all: [] });

// enums in plain words + typed values
eq("If the customer is elderly and aged 60 or more, hold it as a social engineering scam, and keep checking the rest.",
  { all: [leaf("event.customer.segment", "eq", "ELDERLY"), leaf("event.customer.age_band", "eq", "60+")] });
eq("Decline it as mule activity when the transfer was sent by RTGS and the amount is no more than 2000 Taka. Don't check any further rules.",
  { all: [leaf("event.rail", "eq", "RTGS"), leaf("event.amount", "lte", 2000)] },
  { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: false }, true);
eq("If whether the payee is new equals the number 1, hold it as an account takeover, and keep checking the rest.",
  leaf("counterparty.is_new", "eq", 1));
eq('If the amount equals the string "7000", hold it as mule activity, and keep checking the rest.',
  leaf("event.amount", "eq", "7000"));
eq("If the login succeeded equals false, hold it as an account takeover, and keep checking the rest.",
  leaf("event.success", "eq", false));
eq("If the memo equals null, approve it with no fraud reason, and keep checking the rest.",
  leaf("event.memo", "eq", null));

// features: windows, distinct, sums, max, latest, minutes-since
eq("If the number of different agents among the earlier MFS cash-outs from the same account in the 90 minutes before this event is 3 or more, hold it as mule activity, and keep checking the rest.",
  leaf("f.agents_90m", "gte", 3));
eq("If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this event is at least 100000 Taka, decline it as an account takeover, and don't check any further rules.",
  leaf("f.out_sum_30m", "gte", 100000));
eq("If the largest card payment amount on the same card in the 30 minutes before this event is more than 5000 Taka, hold it as card testing, and keep checking the rest.",
  leaf("f.card_max_30m", "gt", 5000));
eq('If the memo of the latest earlier transfer from the same account contains any of these, ignoring case: "test", hold it as mule activity, and keep checking the rest.',
  leaf("f.last_memo", "contains_any", ["test"]));
eq('If the method of the latest earlier password reset of the same customer is equal to "SMS_OTP", hold it as an account takeover, and keep checking the rest.',
  leaf("f.last_reset_method", "eq", "SMS_OTP"));
eq("If the minutes since the customer's last successful login is 10 or less, hold it as an account takeover, and keep checking the rest.",
  leaf("f.mins_since_login", "lte", 10));
eq("If the customer has failed to log in 3 or more times in the 25 minutes before this event, hold it as an account takeover, and keep checking the rest.",
  leaf("f.failed_25m", "gte", 3));
eq("If the number of card payments on the same card in the 5 minutes before this event is at least 4, decline it as card testing, and don't check any further rules.",
  leaf("f.card_cnt_5m", "gte", 4));
eq("If the payee was added as a beneficiary 15 minutes ago or less, hold it as a social engineering scam, and keep checking the rest.",
  leaf("counterparty.mins_since_beneficiary_add", "lte", 15));
eq("If the amount as a percentage of the customer's average monthly outgoing amount is 200 or more, hold it as a dormant reactivation, and keep checking the rest.",
  leaf("txn.amount_pct_of_monthly_avg", "gte", 200));

// unknown fact -> missing leaf, never throws; unknown window too
{
  const r = rs("If the customer's risk score is 700 or more, decline it as mule activity, and don't check any further rules.");
  assert.ok(r.when.fact.startsWith("unknown."), JSON.stringify(r.when));
  assert.strictEqual(r.when.op, "gte"); assert.strictEqual(r.when.value, 700);
  n++; console.log("PASS unknown fact", r.when.fact);
  const r2 = rs("If the account has already sent 2 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 45 minutes before this one, hold it as mule activity, and keep checking the rest.");
  assert.ok(r2.when.fact.startsWith("unknown."), JSON.stringify(r2.when));
  n++; console.log("PASS unknown window", r2.when.fact);
  const r3 = rs("If the customer's credit score is missing or null, approve it with no fraud reason, and keep checking the rest.");
  assert.strictEqual(r3.when.op, "is_missing");
  n++; console.log("PASS unknown is_missing", r3.when.fact);
}

// outcome-first two sentences; entry mode; type list
eq("Hold it for the analysts as card testing when the card was used online and the amount is 100 Taka or less. Keep checking the rest.",
  { all: [leaf("event.entry_mode", "eq", "ONLINE"), leaf("event.amount", "lte", 100)] },
  { decision: "HOLD", reason: "CARD_TESTING", freeze: false }, false);


// --- hardening additions: features/fields not covered above, fresh wording ---
eq("If the number of bill payments from the same account in the 20 minutes before this event is at least 3, hold it as mule activity, and keep checking the rest.", leaf("f.bills_20m","gte",3));
eq("If the largest amount among the earlier card payments on the same card in the 120 minutes before this event, including this one, is at least 20000 Taka, hold it as card testing, and keep checking the rest.", leaf("f.card_max_120m","gte",20000));
eq("If the number of MFS cash-outs by the same customer in the 60 minutes before this event is 4 or more, hold it as mule activity, and keep checking the rest.", leaf("f.cash_count_60m","gte",4));
eq("If the number of different accounts that sent transfers to the same payee account in the 30 minutes before this event, including this one, is at least 5, decline it as mule activity, and don't check any further rules.", leaf("f.cp_senders_30m","gte",5));
eq("If the total amount of the earlier transfers or logins of the same customer in the 60 minutes before this event is at least 80000 Taka, hold it as an account takeover, and keep checking the rest.", leaf("f.cust_amt_60m","gte",80000));
eq("If the number of failed logins on the same device in the 30 minutes before this event is at least 4, hold it as an account takeover, and keep checking the rest.", leaf("f.dev_fail_30m","gte",4));
eq("If the number of different customers among the earlier logins or transfers from the same device in the 60 minutes before this event is at least 3, decline it as an account takeover, and don't check any further rules.", leaf("f.dev_people_60m","gte",3));
eq("If the number of different devices among the earlier logins of the same customer in the 60 minutes before this event is 3 or more, hold it as an account takeover, and keep checking the rest.", leaf("f.devices_60m","gte",3));
eq('If the memo of the latest earlier transfer or MFS cash-out from the same account contains any of these, ignoring case: "refund", hold it as a social engineering scam, and keep checking the rest.', leaf("f.last_out_memo","contains_any",["refund"]));
eq("If the minutes since the customer last changed their device is 30 or less, hold it as an account takeover, and keep checking the rest.", leaf("f.mins_since_device_change","lte",30));
eq("If the minutes since the last failed login of the same customer is less than 5, hold it as an account takeover, and keep checking the rest.", leaf("f.mins_since_fail","lt",5));
eq("If the minutes since the customer last reset their password is no more than 45, hold it as an account takeover, and keep checking the rest.", leaf("f.mins_since_reset","lte",45));
eq("If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this event, including this one, is at least 50000 Taka, decline it as an account takeover, and don't check any further rules.", leaf("f.out_sum_30m_inc","gte",50000));
eq("If the number of different accounts that sent transfers to the same payee account in the 60 minutes before this event is at least 4, hold it as mule activity, and keep checking the rest.", leaf("f.payers_60m","gte",4));
eq("If the number of different accounts that sent transfers to the same payee account in the 60 minutes before this event, including this one, is at least 4, hold it as mule activity, and keep checking the rest.", leaf("f.senders_to_cp_60m","gte",4));
eq("If the number of small card payments of 100 Taka or less on the same card in the 10 minutes before this event is at least 3, decline it as card testing, and don't check any further rules.", leaf("f.small_card_10m","gte",3));
eq("If the largest transfer amount from the same account in the 60 minutes before this event is more than 70000 Taka, hold it as an account takeover, and keep checking the rest.", leaf("f.tr_max_60m","gt",70000));
eq("If the customer first paid this payee 7 days ago or less, hold it as a social engineering scam, and keep checking the rest.", leaf("counterparty.first_seen_days","lte",7));
eq("If the place where this event was made is not the customer's home city, hold it as an account takeover, and keep checking the rest.", leaf("txn.geo_is_home","eq",false));
eq("Hold it as a social engineering scam when the customer is in the expat family segment and the amount is at least 25000 Taka, and keep checking the rest.",
  { all: [leaf("event.customer.segment","eq","EXPAT_FAMILY"), leaf("event.amount","gte",25000)] });
eq("If the customer is aged 46 to 59, hold it as a social engineering scam, and keep checking the rest.", leaf("event.customer.age_band","eq","46-59"));
eq('If the merchant is equal to "M-55", hold it as card testing, and keep checking the rest.', leaf("event.merchant.id","eq","M-55"));
eq('If the password was reset by "SMS_OTP", hold it as an account takeover, and keep checking the rest.', leaf("event.method","eq","SMS_OTP"));
eq("If the payee is not a confirmed fraudster, approve it with no fraud reason, and keep checking the rest.", leaf("counterparty.confirmed_fraud","eq",false));

console.log(`\nALL ${n} TESTS PASSED`);
