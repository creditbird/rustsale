#!/usr/bin/env python3
"""RS-V4 PERF-1 (#221): deterministic ~10k-conversation dataset in the *legacy* (v3) SQLite format.

One file feeds both sides of the gate: v3 `rustsale-core` (`init_db` migrates it) and the Rul db /
worker (`db.open` adds `search_key`). Conversations, participants, identities, leads and messages
match each other: every direct conversation has one identity linked to one lead, whose phone/name
appear in the messages; groups have 3-8 shared members.

    python3 scripts/v4/perf/gen_dataset.py OUT.db [--conversations 10000] [--seed 42]
                                          [--messages-mean 20]

Writes OUT.db and OUT.db.manifest.json (counts, hot conversation ids, search terms with the number
of leads each must match). Needs only python3 (stdlib). Refuses to overwrite an existing file.
"""
import argparse
import json
import math
import random
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCHEMA = HERE.parent.parent.parent / "rul-core" / "db" / "legacy_schema.sql"

HO = ["Nguyễn", "Trần", "Lê", "Phạm", "Hoàng", "Huỳnh", "Phan", "Vũ", "Võ", "Đặng", "Bùi", "Đỗ", "Hồ", "Ngô", "Dương", "Lý"]
DEM = ["Văn", "Thị", "Minh", "Quốc", "Hữu", "Ngọc", "Thanh", "Đức", "Anh", "Gia", "Khánh", "Bảo"]
TEN = ["An", "Bình", "Châu", "Dũng", "Giang", "Hà", "Hải", "Hiếu", "Hùng", "Khôi", "Lan", "Linh", "Long", "Mai", "Nam", "Phúc", "Quân", "Sơn", "Thảo", "Trang", "Tuấn", "Việt", "Yến", "Ánh", "Ðạt"]
CO = ["Công ty TNHH", "Công ty CP", "Cửa hàng", "Doanh nghiệp", "Xưởng"]
NGANH = ["Thương mại", "Vận tải", "Xây dựng", "Nội thất", "Thực phẩm", "Du lịch", "Công nghệ", "Dệt may", "Cơ khí", "Thời trang"]
OWNERS = ["Lan", "Hùng", "Mai", "Khôi", "Thảo"]
STATUSES = ["New", "Contacted", "Qualified", "Proposal", "Won", "Lost"]
INBOUND = ["Chào shop, cho mình hỏi giá sản phẩm này", "Bên mình còn hàng không ạ?", "Mình muốn đặt 20 cái, giao về Đà Nẵng", "Gửi mình báo giá nhé", "Cảm ơn shop nhiều", "Khi nào giao hàng được ạ?", "Mình chuyển khoản rồi nhé", "Ok mình xem thử", "Có chiết khấu cho đơn lớn không?", "Cho mình xin địa chỉ cửa hàng"]
OUTBOUND = ["Dạ chào anh/chị, em gửi báo giá ngay ạ", "Dạ còn hàng ạ, anh/chị cần số lượng bao nhiêu?", "Dạ đơn trên 10 triệu bên em giảm 5% ạ", "Em đã nhận được thanh toán, cảm ơn anh/chị", "Dạ em giao trong 2 ngày ạ", "Em gửi anh/chị catalogue mới nhất nhé"]
CHANNELS = [("zalo", "zalo-acc-1", "Zalo Shop 1"), ("zalo", "zalo-acc-2", "Zalo Shop 2"), ("whatsapp", "wa-acc-1", "WhatsApp Sales"), ("messenger", "fb-page-1", "Fanpage"), ("email", "mail-acc-1", "sales@example.vn")]
EPOCH_END = datetime(2026, 12, 1, 12, 0, 0, tzinfo=timezone.utc)


def iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def schema_statements() -> list[str]:
    text = SCHEMA.read_text(encoding="utf-8")
    return [s.strip() for s in text.split("-- @@") if s.strip()]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--conversations", type=int, default=10_000)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--messages-mean", type=float, default=20.0)
    ap.add_argument("--hot", type=int, default=10, help="conversations with 1000 messages")
    a = ap.parse_args()
    out = Path(a.out)
    if out.exists():
        print(f"refusing to overwrite {out}", file=sys.stderr)
        return 2
    rng = random.Random(a.seed)
    conn = sqlite3.connect(out)
    conn.execute("PRAGMA journal_mode=OFF")
    conn.execute("PRAGMA synchronous=OFF")
    for st in schema_statements():
        conn.execute(st)
    now = iso(EPOCH_END)

    for ch, key, name in CHANNELS:
        conn.execute(
            "INSERT INTO channel_accounts(channel, provider_account_key, display_name, connection_status, created_at, updated_at) VALUES (?,?,?,?,?,?)",
            (ch, key, name, "connected", now, now),
        )
    accounts = [(i + 1, c[0]) for i, c in enumerate(CHANNELS)]

    n = a.conversations
    n_group = n // 10
    n_direct = n - n_group
    n_extra_leads = n // 10  # leads without a conversation
    used_phones: set[str] = set()

    def phone() -> str:
        while True:
            p = "09" + "".join(str(rng.randrange(10)) for _ in range(8))
            if p not in used_phones:
                used_phones.add(p)
                return p

    def person() -> str:
        return f"{rng.choice(HO)} {rng.choice(DEM)} {rng.choice(TEN)}"

    # --- leads (one per direct conversation, plus standalone ones) ---
    lead_rows = []
    lead_meta = []  # (name, company, email, phone)
    for i in range(n_direct + n_extra_leads):
        nm = person()
        co = f"{rng.choice(CO)} {rng.choice(NGANH)} {rng.choice(TEN)}"
        ph = phone()
        em = f"lead{i + 1}@example.vn"
        ts = iso(EPOCH_END - timedelta(days=rng.randrange(0, 400)))
        lead_rows.append((nm, co, rng.choice(STATUSES), float(rng.randrange(0, 500)) * 1_000_000.0, ts, rng.choice(OWNERS), em, ph))
        lead_meta.append((nm, co, em, ph))
    conn.executemany(
        "INSERT INTO leads(name, company, status, value, last_activity, owner, email, phone, currency, custom_fields_json) VALUES (?,?,?,?,?,?,?,?,'VND','{}')",
        lead_rows,
    )

    # --- identities: direct (linked to a lead), group members (unlinked) ---
    n_members = max(50, n // 20)
    ident_rows = []
    for i in range(n_direct):
        ch = accounts[i % len(accounts)]
        ident_rows.append((i + 1, ch[0], ch[1], f"ns-{ch[0]}", f"ext-d-{i + 1}", lead_meta[i][0], now, now))
    for j in range(n_members):
        ch = accounts[j % 3]  # zalo x2, whatsapp
        ident_rows.append((None, ch[0], ch[1], f"ns-{ch[0]}", f"ext-m-{j + 1}", person(), now, now))
    conn.executemany(
        "INSERT INTO channel_identities(lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at, link_source) VALUES (?,?,?,?,?,?,?,?,'manual')",
        [(r[0], r[2], r[1], r[3], r[4], r[5], r[6], r[7]) for r in ident_rows],
    )

    # --- conversations, participants, messages ---
    hot_ids = set(rng.sample(range(1, n_direct + 1), a.hot))
    sigma = 1.0
    mu = math.log(max(a.messages_mean, 1.0)) - sigma * sigma / 2
    conv_rows, part_rows, msg_rows = [], [], []
    msg_total = 0
    for cid in range(1, n + 1):
        direct = cid <= n_direct
        if direct:
            acc_id, acc_ch = accounts[(cid - 1) % len(accounts)]
            kind = "email_thread" if acc_ch == "email" else "direct"
            title = lead_meta[cid - 1][0]
            members = [cid]  # identity id == lead index + 1
        else:
            acc_id, acc_ch = accounts[(cid - 1) % 3]
            kind = "group"
            title = f"Nhóm {rng.choice(NGANH)} {cid}"
            members = [n_direct + 1 + rng.randrange(n_members) for _ in range(rng.randrange(3, 9))]
            members = sorted(set(members))
        count = 1000 if (direct and cid in hot_ids) else max(1, min(400, int(rng.lognormvariate(mu, sigma))))
        start = EPOCH_END - timedelta(days=rng.randrange(1, 300), seconds=rng.randrange(86_400))
        t = start
        last = t
        for k in range(count):
            t = t + timedelta(seconds=rng.randrange(20, 4000))
            inbound = rng.random() < 0.6
            if inbound:
                text = rng.choice(INBOUND)
                if k % 7 == 0 and direct:
                    text += f" (SĐT {lead_meta[cid - 1][3]})"
                sender = members[0] if direct else rng.choice(members)
            else:
                text = rng.choice(OUTBOUND)
                sender = None
            status = "read" if (not inbound or k < count - 2 or rng.random() < 0.7) else "received"
            msg_rows.append((cid, sender, "inbound" if inbound else "outbound", f"m-{cid}-{k}", "text", text, iso(t), iso(t), status))
            last = t
        msg_total += count
        conv_rows.append((acc_id, f"thread-{cid}", kind, title, iso(last), iso(start), iso(last)))
        for ident in members:
            part_rows.append((cid, ident, "member"))
    conn.executemany(
        "INSERT INTO channel_conversations(channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
        conv_rows,
    )
    conn.executemany("INSERT INTO conversation_participants(conversation_id, identity_id, participant_role) VALUES (?,?,?)", part_rows)
    conn.executemany(
        "INSERT INTO messages(conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?,?,?,?,?,?,?,?,?)",
        msg_rows,
    )
    conn.commit()

    # --- manifest: terms and how many leads each must match (name/company/email/phone, lowercase contains) ---
    def matches(term: str) -> int:
        t = term.lower()
        return sum(1 for m in lead_meta if any(t in f.lower() for f in m))

    terms = ["nguyễn", "trần văn", "công ty tnhh vận tải", "khôi", lead_meta[7][3], lead_meta[7][2], "zzz-no-match"]
    manifest = {
        "seed": a.seed,
        "conversations": n,
        "direct": n_direct,
        "groups": n_group,
        "leads": len(lead_meta),
        "messages": msg_total,
        "channel_accounts": len(CHANNELS),
        "hot_conversation_ids": sorted(hot_ids),
        "mid_conversation_id": n_direct // 2,
        "search_terms": [{"term": t, "leads": matches(t)} for t in terms],
        "save_lead_ids": [1, 100, 5000, n_direct],
    }
    conn.close()
    Path(str(out) + ".manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
