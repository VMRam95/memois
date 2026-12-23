import Foundation

/// Without headphones the microphone also picks up what comes out of the speakers, so the
/// other people's words arrive twice: once as theirs and once as "Me". This removes the copy.
enum EchoFilter {
    struct Word: Equatable {
        let text: String
        let startMs: Int
        let endMs: Int
    }

    /// The same sound reaches both sources almost at once. Somebody repeating a phrase takes longer.
    /// Word times drift up to two seconds in long turns, so a long match gets more room.
    private static let shiftMs = 1000, longMatchShiftMs = 2500, longMatch = 8

    /// - Parameter systemIsLoud: whether the system audio was playing something between two moments.
    /// - Returns: the parts of a microphone turn that were really said into the microphone.
    static func keep(_ words: [Word], system: [Word], systemIsLoud: (Int, Int) -> Bool) -> [[Word]] {
        guard let first = words.first, let last = words.last else { return [] }
        let near = system.filter { $0.endMs >= first.startMs - longMatchShiftMs && $0.startMs <= last.endMs + longMatchShiftMs }
        var copied = matches(words, near, within: shiftMs)
        let loose = matches(words, near, within: longMatchShiftMs)
        if loose.count >= longMatch { copied = loose }
        // The two transcripts of the same speech differ quite a bit: 40% of equal words is already an echo.
        guard copied.count * 5 >= words.count * 2, !copied.isEmpty else { return [words] }

        // An echo with a real answer behind it: keep what was said while the speakers were quiet.
        var kept: [[Word]] = []
        var previous = -2
        for (index, word) in words.enumerated()
        where !copied.contains(index) && !systemIsLoud(word.startMs - 200, word.endMs) {
            if previous == index - 1 { kept[kept.count - 1].append(word) } else { kept.append([word]) }
            previous = index
        }
        return kept
    }

    /// Longest common sequence of words, said at about the same time.
    private static func matches(_ a: [Word], _ b: [Word], within shiftMs: Int) -> Set<Int> {
        guard !b.isEmpty else { return [] }
        let keysA = a.map { QuoteIndex.key($0.text) }, keysB = b.map { QuoteIndex.key($0.text) }
        func equal(_ i: Int, _ j: Int) -> Bool {
            !keysA[i].isEmpty && keysA[i] == keysB[j] && abs(a[i].startMs - b[j].startMs) <= shiftMs
        }
        var length = Array(repeating: Array(repeating: 0, count: b.count + 1), count: a.count + 1)
        for i in a.indices.reversed() {
            for j in b.indices.reversed() {
                length[i][j] = equal(i, j) ? length[i + 1][j + 1] + 1 : max(length[i + 1][j], length[i][j + 1])
            }
        }
        var found: Set<Int> = [], i = 0, j = 0
        while i < a.count, j < b.count {
            if equal(i, j) { found.insert(i); i += 1; j += 1 }
            else if length[i + 1][j] >= length[i][j + 1] { i += 1 } else { j += 1 }
        }
        return found
    }
}
