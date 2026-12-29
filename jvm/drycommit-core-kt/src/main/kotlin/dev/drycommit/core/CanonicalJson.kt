package dev.drycommit.core

import java.math.BigDecimal
import java.math.BigInteger
import kotlin.math.abs

/**
 * Dependency-free canonical JSON serializer and recursive-descent parser.
 * Produces byte-identical output to `packages/core-ts/src/canonical-json.ts`
 * so HMAC signatures match across TypeScript and JVM runtimes.
 */
object CanonicalJson {

    @JvmStatic
    fun stringify(value: Any?): String {
        val sb = StringBuilder(64)
        appendValue(value, sb)
        return sb.toString()
    }

    @JvmStatic
    fun parse(json: String): Any? {
        val parser = Parser(json)
        parser.skipWhitespace()
        val value = parser.parseValue()
        parser.skipWhitespace()
        if (!parser.isAtEnd()) {
            throw IllegalArgumentException("Unexpected trailing JSON content at index ${parser.index}")
        }
        return value
    }

    @JvmStatic
    @Suppress("UNCHECKED_CAST")
    fun parseObject(json: String): Map<String, Any?> {
        val parsed = parse(json)
        if (parsed !is Map<*, *>) {
            throw IllegalArgumentException("Expected top-level JSON object")
        }
        return parsed as Map<String, Any?>
    }

    private fun appendValue(value: Any?, sb: StringBuilder) {
        when (value) {
            null -> sb.append("null")
            is Boolean -> sb.append(if (value) "true" else "false")
            is String -> appendString(value, sb)
            is Int, is Long, is Short, is Byte, is BigInteger -> sb.append(value.toString())
            is Double -> sb.append(formatJsNumber(value))
            is Float -> {
                val d = value.toDouble()
                if (!d.isFinite()) sb.append("null") else appendValue(d, sb)
            }
            is BigDecimal -> {
                val stripped = value.stripTrailingZeros()
                if (stripped.scale() <= 0) {
                    sb.append(stripped.toBigInteger().toString())
                } else {
                    sb.append(stripped.toPlainString())
                }
            }
            is Enum<*> -> appendString(value.name, sb)
            is Iterable<*> -> {
                sb.append('[')
                var first = true
                for (item in value) {
                    if (!first) sb.append(',')
                    first = false
                    appendValue(item, sb)
                }
                sb.append(']')
            }
            is Array<*> -> {
                sb.append('[')
                for (i in value.indices) {
                    if (i > 0) sb.append(',')
                    appendValue(value[i], sb)
                }
                sb.append(']')
            }
            is Map<*, *> -> {
                val sortedKeys = value.keys
                    .filterNotNull()
                    .map { it to it.toString() }
                    .sortedBy { it.second }
                sb.append('{')
                var first = true
                for ((origKey, keyStr) in sortedKeys) {
                    if (!first) sb.append(',')
                    first = false
                    appendString(keyStr, sb)
                    sb.append(':')
                    appendValue(value[origKey], sb)
                }
                sb.append('}')
            }
            else -> appendString(value.toString(), sb)
        }
    }

    /**
     * Formats an IEEE 754 Double to align with ECMA-262 Number::toString (JS JSON.stringify)
     * for normal doubles, standard notation thresholds (`1e-7`, `1e+21`, `-0.0` -> `"0"`, `2^63`,
     * `Double.MAX_VALUE`, `Double.MIN_NORMAL`), and explicit `Double.MIN_VALUE` normalization
     * (`5e-324`). Exotic subnormal shortest-digit tie-breaking delegates to the host JVM's
     * `Double.toString` and is not guaranteed to match JS byte-for-byte.
     */
    private fun formatJsNumber(value: Double): String {
        if (!value.isFinite()) return "null"
        if (value == 0.0) return "0"

        val negative = value < 0.0
        val magnitude = abs(value)
        if (magnitude == Double.MIN_VALUE) {
            return if (negative) "-5e-324" else "5e-324"
        }
        val raw = magnitude.toString()
        val expIdx = raw.indexOfAny(charArrayOf('E', 'e'))
        val mantissa = if (expIdx >= 0) raw.substring(0, expIdx) else raw
        val exp = if (expIdx >= 0) raw.substring(expIdx + 1).toInt() else 0

        val dotIdx = mantissa.indexOf('.')
        val rawDigits = if (dotIdx >= 0) {
            mantissa.substring(0, dotIdx) + mantissa.substring(dotIdx + 1)
        } else {
            mantissa
        }
        var decPos = (if (dotIdx >= 0) dotIdx else mantissa.length) + exp

        var start = 0
        while (start < rawDigits.length && rawDigits[start] == '0') {
            start++
            decPos--
        }
        var end = rawDigits.length
        while (end > start && rawDigits[end - 1] == '0') {
            end--
        }
        val digits = rawDigits.substring(start, end)
        val k = digits.length
        val n = decPos

        val formatted = when {
            k <= n && n <= 21 -> digits + "0".repeat(n - k)
            n in 1 until k -> "${digits.substring(0, n)}.${digits.substring(n)}"
            n in -5..0 -> "0.${"0".repeat(-n)}$digits"
            else -> {
                val e = n - 1
                val sign = if (e >= 0) "+" else ""
                if (k == 1) {
                    "${digits}e$sign$e"
                } else {
                    "${digits[0]}.${digits.substring(1)}e$sign$e"
                }
            }
        }
        return if (negative) "-$formatted" else formatted
    }

    private fun appendString(str: String, sb: StringBuilder) {
        sb.append('"')
        for (ch in str) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u")
                        sb.append(ch.code.toString(16).padStart(4, '0'))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }

    private class Parser(private val input: String) {
        var index: Int = 0
            private set

        fun isAtEnd(): Boolean = index >= input.length

        fun skipWhitespace() {
            while (index < input.length && input[index].isWhitespace()) {
                index++
            }
        }

        fun parseValue(): Any? {
            skipWhitespace()
            if (isAtEnd()) throw IllegalArgumentException("Unexpected end of JSON input")
            return when (input[index]) {
                '{' -> parseObject()
                '[' -> parseArray()
                '"' -> parseString()
                't' -> expectLiteral("true", true)
                'f' -> expectLiteral("false", false)
                'n' -> expectLiteral("null", null)
                '-', in '0'..'9' -> parseNumber()
                else -> throw IllegalArgumentException("Unexpected character '${input[index]}' at index $index")
            }
        }

        private fun parseObject(): Map<String, Any?> {
            expect('{')
            val map = linkedMapOf<String, Any?>()
            skipWhitespace()
            if (!isAtEnd() && input[index] == '}') {
                index++
                return map
            }
            while (true) {
                skipWhitespace()
                if (isAtEnd() || input[index] != '"') {
                    throw IllegalArgumentException("Expected object key string at index $index")
                }
                val key = parseString()
                skipWhitespace()
                expect(':')
                val value = parseValue()
                map[key] = value
                skipWhitespace()
                if (isAtEnd()) throw IllegalArgumentException("Unterminated JSON object")
                when (input[index]) {
                    ',' -> index++
                    '}' -> {
                        index++
                        return map
                    }
                    else -> throw IllegalArgumentException("Expected ',' or '}' at index $index")
                }
            }
        }

        private fun parseArray(): List<Any?> {
            expect('[')
            val list = mutableListOf<Any?>()
            skipWhitespace()
            if (!isAtEnd() && input[index] == ']') {
                index++
                return list
            }
            while (true) {
                list.add(parseValue())
                skipWhitespace()
                if (isAtEnd()) throw IllegalArgumentException("Unterminated JSON array")
                when (input[index]) {
                    ',' -> index++
                    ']' -> {
                        index++
                        return list
                    }
                    else -> throw IllegalArgumentException("Expected ',' or ']' at index $index")
                }
            }
        }

        private fun parseString(): String {
            expect('"')
            val sb = StringBuilder()
            while (!isAtEnd()) {
                val ch = input[index++]
                if (ch == '"') return sb.toString()
                if (ch == '\\') {
                    if (isAtEnd()) throw IllegalArgumentException("Unterminated escape sequence")
                    when (val esc = input[index++]) {
                        '"', '\\', '/' -> sb.append(esc)
                        'b' -> sb.append('\b')
                        'f' -> sb.append('\u000C')
                        'n' -> sb.append('\n')
                        'r' -> sb.append('\r')
                        't' -> sb.append('\t')
                        'u' -> {
                            if (index + 4 > input.length) {
                                throw IllegalArgumentException("Incomplete unicode escape at index $index")
                            }
                            val hex = input.substring(index, index + 4)
                            index += 4
                            sb.append(hex.toInt(16).toChar())
                        }
                        else -> throw IllegalArgumentException("Invalid escape '\\$esc' at index ${index - 1}")
                    }
                } else {
                    sb.append(ch)
                }
            }
            throw IllegalArgumentException("Unterminated JSON string")
        }

        private fun parseNumber(): Number {
            val start = index
            if (!isAtEnd() && input[index] == '-') index++
            while (!isAtEnd() && input[index] in '0'..'9') index++
            var isFloating = false
            if (!isAtEnd() && input[index] == '.') {
                isFloating = true
                index++
                while (!isAtEnd() && input[index] in '0'..'9') index++
            }
            if (!isAtEnd() && (input[index] == 'e' || input[index] == 'E')) {
                isFloating = true
                index++
                if (!isAtEnd() && (input[index] == '+' || input[index] == '-')) index++
                while (!isAtEnd() && input[index] in '0'..'9') index++
            }
            val token = input.substring(start, index)
            return if (isFloating) {
                token.toDouble()
            } else {
                token.toLongOrNull() ?: BigInteger(token)
            }
        }

        private fun expect(expected: Char) {
            if (isAtEnd() || input[index] != expected) {
                throw IllegalArgumentException("Expected '$expected' at index $index")
            }
            index++
        }

        private fun <T> expectLiteral(literal: String, result: T): T {
            if (!input.startsWith(literal, index)) {
                throw IllegalArgumentException("Expected '$literal' at index $index")
            }
            index += literal.length
            return result
        }
    }
}
