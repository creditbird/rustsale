// RS #479: known-answer vectors for rul-core/wa/wl/wa_astate.wl, generated with Go standard library code that is a line-by-line copy of the pure
// functions of whatsmeow appstate (hash.go generateContentMAC / generateSnapshotMAC / generatePatchMAC / updateHash's lthash, keys.go expand,
// lthash/lthash.go). Run:  go run gen_appstate_vectors.go > appstate_vectors.json   (Go >= 1.24, standard library only)
package main

import (
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"hash"
	"os"
)

func hk(ikm, info []byte, n int) []byte {
	out, err := hkdf.Key(sha256.New, ikm, nil, string(info), n)
	if err != nil {
		panic(err)
	}
	return out
}

func u64(v uint64) []byte { b := make([]byte, 8); binary.BigEndian.PutUint64(b, v); return b }

func concatAndHMAC(alg func() hash.Hash, key []byte, data ...[]byte) []byte {
	h := hmac.New(alg, key)
	for _, d := range data {
		h.Write(d)
	}
	return h.Sum(nil)
}

func generateContentMAC(op byte, data, keyID, key []byte) []byte {
	return concatAndHMAC(sha512.New, key, []byte{op + 1}, keyID, data, u64(uint64(len(keyID)+1)))[:32]
}

func perform(base, in []byte, sub bool) {
	for i := 0; i < len(base); i += 2 {
		x := binary.LittleEndian.Uint16(base[i:])
		y := binary.LittleEndian.Uint16(in[i:])
		if sub {
			binary.LittleEndian.PutUint16(base[i:], x-y)
		} else {
			binary.LittleEndian.PutUint16(base[i:], x+y)
		}
	}
}

func subThenAdd(base []byte, sub, add [][]byte) []byte {
	out := append([]byte(nil), base...)
	for _, it := range sub {
		perform(out, hk(it, []byte("WhatsApp Patch Integrity"), 128), true)
	}
	for _, it := range add {
		perform(out, hk(it, []byte("WhatsApp Patch Integrity"), 128), false)
	}
	return out
}

func pat(n int, seed byte) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i*7+int(seed)*13+3) ^ seed
	}
	return b
}

func H(b []byte) string { return hex.EncodeToString(b) }

type Mut struct {
	Name, Index                                  string
	Op                                           int
	KeyID, Data, KeyData, Key, ValueMAC, IndexMac string
}

func main() {
	out := map[string]any{}
	kd := pat(32, 1)
	keys := hk(kd, []byte("WhatsApp Mutation Keys"), 160)
	out["keyData"] = H(kd)
	out["keys"] = H(keys)
	valKey := keys[64:96]

	var vm []map[string]string
	for _, tc := range []struct {
		op   byte
		kid  int
		dlen int
	}{{0, 6, 64}, {1, 6, 64}, {0, 1, 0}, {0, 32, 1}, {1, 6, 100}, {0, 6, 111}, {0, 6, 112}, {0, 6, 113}, {1, 6, 241}, {0, 6, 500}, {0, 255, 48}} {
		kid := pat(tc.kid, byte(tc.kid))
		d := pat(tc.dlen, byte(tc.dlen))
		vm = append(vm, map[string]string{
			"op": string(rune('0' + tc.op)), "keyId": H(kid), "data": H(d), "mac": H(generateContentMAC(tc.op, d, kid, valKey)),
		})
	}
	out["valueMacs"] = vm

	var im []map[string]string
	for _, idx := range []string{`["pin_v1","1234567890@s.whatsapp.net"]`, `["mute","120363025246125486@g.us"]`, `[]`, `["archive","x"]`} {
		im = append(im, map[string]string{"index": H([]byte(idx)), "mac": H(concatAndHMAC(sha256.New, keys[0:32], []byte(idx)))})
	}
	out["indexMacs"] = im

	var sm []map[string]string
	var pm []map[string]string
	lth := pat(128, 9)
	for i, name := range []string{"critical_block", "critical_unblock_low", "regular_low", "regular_high", "regular"} {
		ver := uint64(1 + i*1000003)
		sm = append(sm, map[string]string{
			"lthash": H(lth), "version": H(u64(ver)), "name": name,
			"mac": H(concatAndHMAC(sha256.New, keys[96:128], lth, u64(ver), []byte(name))),
		})
		snap := pat(32, byte(20+i))
		var tails [][]byte
		for j := 0; j < i; j++ {
			tails = append(tails, pat(32, byte(40+j)))
		}
		parts := [][]byte{snap}
		parts = append(parts, tails...)
		head := append([]byte(nil), snap...)
		for _, t := range tails {
			head = append(head, t...)
		}
		parts = append(parts, u64(ver+7), []byte(name))
		pm = append(pm, map[string]string{
			"head": H(head), "version": H(u64(ver + 7)), "name": name,
			"mac": H(concatAndHMAC(sha256.New, keys[128:160], parts...)),
		})
	}
	out["snapshotMacs"] = sm
	out["patchMacs"] = pm

	// LTHash sequences (wrap-around of the 16-bit words is exercised by 40 additions)
	var lt []map[string]any
	zero := make([]byte, 128)
	var add [][]byte
	for i := 0; i < 40; i++ {
		add = append(add, pat(32, byte(100+i)))
	}
	st1 := subThenAdd(zero, nil, add)
	lt = append(lt, map[string]any{"state": H(zero), "remove": []string{}, "add": hexes(add), "result": H(st1)})
	rem := add[3:11]
	add2 := [][]byte{pat(32, 200), pat(32, 201), pat(32, 202)}
	st2 := subThenAdd(st1, rem, add2)
	lt = append(lt, map[string]any{"state": H(st1), "remove": hexes(rem), "add": hexes(add2), "result": H(st2)})
	st3 := subThenAdd(zero, add[:2], nil) // below zero: wraps
	lt = append(lt, map[string]any{"state": H(zero), "remove": hexes(add[:2]), "add": []string{}, "result": H(st3)})
	out["lthash"] = lt

	// single items of other lengths
	var li []map[string]any
	for _, n := range []int{0, 1, 16, 32, 100} {
		it := pat(n, byte(n))
		li = append(li, map[string]any{"state": H(st2), "item": H(it), "sub": 0, "result": H(subThenAdd(st2, nil, [][]byte{it}))})
		li = append(li, map[string]any{"state": H(st2), "item": H(it), "sub": 1, "result": H(subThenAdd(st2, [][]byte{it}, nil))})
	}
	out["lthashItem"] = li

	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", " ")
	enc.Encode(out)
}

func hexes(l [][]byte) []string {
	var r []string
	for _, b := range l {
		r = append(r, H(b))
	}
	return r
}
