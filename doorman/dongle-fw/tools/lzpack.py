#!/usr/bin/env python3
"""Packs a bank image for the install image's payload (src/lz_unpack.h has the format).

usage: lzpack.py IN.bin OUT.lz
Greedy LZ77 with hash chains; checks its own output with a Python unpacker before writing it.
"""
import struct
import sys
import zlib

MAGIC = 0x5A4C484F
COMPACT_MAGIC = 0x324C484F
MIN_MATCH = 4
WINDOW = 65535
CHAIN = 256          # candidates tried per position


def ext(n):
    out = bytearray()
    n -= 15
    while n >= 255:
        out.append(255)
        n -= 255
    out.append(n)
    return out


def sequence(lits, off, mlen, compact=False):
    lit_n = len(lits)
    m = None if off is None else mlen - (3 if compact else MIN_MATCH)
    token = (min(lit_n, 15) << 4) | (0 if m is None else min(m, 15))
    out = bytearray([token])
    if lit_n >= 15:
        out += ext(lit_n)
    out += lits
    if off is not None:
        if compact:
            while off >= 128:
                out.append((off & 127) | 128)
                off >>= 7
            out.append(off)
        else:
            out += struct.pack('<H', off)
        if m >= 15:
            out += ext(m)
    return out


def pack(data):
    n = len(data)
    heads = {}
    out = bytearray()
    lit_start = 0
    i = 0

    def insert(p):
        if p + MIN_MATCH <= n:
            heads.setdefault(data[p:p + MIN_MATCH], []).append(p)

    def best_match(pos):
        best_len, best_off = 0, 0
        if pos + MIN_MATCH <= n:
            cands = heads.get(data[pos:pos + MIN_MATCH], ())
            tried = 0
            for p in reversed(cands):
                if pos - p > WINDOW:
                    break
                if p >= pos:
                    continue
                l = MIN_MATCH
                while pos + l < n and data[p + l] == data[pos + l]:
                    l += 1
                if l > best_len:
                    best_len, best_off = l, pos - p
                tried += 1
                if tried >= CHAIN:
                    break
        return best_len, best_off

    while i < n:
        best_len, best_off = best_match(i)
        if best_len >= MIN_MATCH:
            # XJBHouse lazy match: defer emitting a short match if i+1 yields a longer match
            # (same wire format verified by lzcheck & src/lz_unpack.h; saves ~1 KB on stub_sd).
            insert(i)
            next_len, _ = best_match(i + 1)
            if next_len > best_len:
                i += 1
                continue
            out += sequence(data[lit_start:i], best_off, best_len)
            for p in range(i + 1, i + best_len):
                insert(p)
            i += best_len
            lit_start = i
        else:
            insert(i)
            i += 1
    out += sequence(data[lit_start:n], None, 0)
    return bytes(out)


def pack_tight(data):
    """Minimize encoded bytes over the matches found by the bounded hash chain."""
    minimum = 3
    n = len(data)
    cost = [n * 2 + 32] * (n + 1)
    cost[0] = 0
    previous = [None] * (n + 1)
    heads, starts = {}, []
    def extra(value):
        return 0 if value < 15 else 1 + (value - 15) // 255
    for i in range(n + 1):
        # A later sequence start with equal or lower cost minus position dominates an older one.
        if i == 0 or previous[i] is not None:
            while starts and cost[starts[-1]] - starts[-1] >= cost[i] - i:
                starts.pop()
            starts.append(i)
        if i == n:
            tail = min(starts, key=lambda j: cost[j] + i - j + extra(i - j))
            break
        key = data[i:i + minimum]
        if len(key) != minimum:
            continue
        chain = heads.setdefault(key, [])
        best = [None, None, None]  # longest match for each encoded offset width
        for pos in reversed(chain[-CHAIN:]):
            if i - pos > WINDOW:
                break
            match = minimum
            while i + match < n and data[pos + match] == data[i + match]:
                match += 1
            offset = i - pos
            width = (offset.bit_length() - 1) // 7
            if best[width] is None or match > best[width][0]:
                best[width] = (match, offset)
        chain.append(i)
        if not any(best):
            continue
        start = min(starts, key=lambda j: cost[j] + i - j + extra(i - j))
        covered = minimum - 1
        for width, candidate in enumerate(best, 1):
            if candidate is None:
                continue
            length, offset = candidate
            prefix = cost[start] + 1 + width + i - start + extra(i - start)
            for match in range(covered + 1, length + 1):
                next_cost = prefix + extra(match - minimum)
                end = i + match
                if next_cost < cost[end]:
                    cost[end] = next_cost
                    previous[end] = (start, i, offset)
            covered = max(covered, length)
    chunks = [sequence(data[tail:], None, 0, True)]
    end = tail
    while end:
        start, pos, offset = previous[end]
        chunks.append(sequence(data[start:pos], offset, end - pos, True))
        end = start
    return b''.join(reversed(chunks))


def unpack(s, raw, compact=False):
    out = bytearray()
    i = 0

    def rd_ext(v):
        nonlocal i
        if v != 15:
            return v
        while True:
            b = s[i]
            i += 1
            v += b
            if b != 255:
                return v

    while i < len(s):
        t = s[i]
        i += 1
        lit = rd_ext(t >> 4)
        out += s[i:i + lit]
        i += lit
        if i == len(s):
            break
        if compact:
            off, shift = 0, 0
            while True:
                b = s[i]
                i += 1
                off |= (b & 127) << shift
                if not b & 128: break
                shift += 7
        else:
            off = s[i] | s[i + 1] << 8
            i += 2
        mlen = rd_ext(t & 15) + (3 if compact else MIN_MATCH)
        for _ in range(mlen):
            out.append(out[-off])
    assert len(out) == raw
    return bytes(out)


def main():
    data = open(sys.argv[1], 'rb').read()
    if len(data) % 4:
        sys.exit('lzpack: image size not a multiple of 4')
    stream = pack(data)
    # Tight SoftDevice stub partitions leave only about 39 KiB for the compressed bank.
    compact = False
    if len(stream) > 39 * 1024:
        tight = pack_tight(data)
        if len(tight) < len(stream):
            compact, stream = True, tight
    if unpack(stream, len(data), compact) != data:
        sys.exit('lzpack: round trip failed')
    crc = zlib.crc32(data) & 0xFFFFFFFF
    payload = struct.pack('<IIII', COMPACT_MAGIC if compact else MAGIC, len(data), crc, len(stream)) + stream
    payload += b'\xff' * (-len(payload) % 4)
    open(sys.argv[2], 'wb').write(payload)


if __name__ == '__main__':
    main()
