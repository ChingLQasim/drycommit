package dev.drycommit.core

import java.math.BigDecimal
import java.math.BigInteger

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
            is Double -> {
                if (!value.isFinite()) {
                    sb.append("null")
                } else if (value == 0.0) {
                    sb.append("0")
                } else if (value % 1.0 == 0.0 && value >= Long.MIN_VALUE.toDouble() && value <= Long.MAX_VALUE.toDouble()) {
                    sb.append(value.toLong().toString())
                } else {
                    sb.append(value.toString())
                }
            }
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
