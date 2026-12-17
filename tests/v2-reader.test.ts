import { describe, expect, test } from "bun:test"
import { readerBody as panelReaderBody } from "../src/v2/panel-library.js"

const { readerBody: guiReaderBody } = require("../src/v2/gui/format.js")

describe("memory item reader bodies", () => {
  test("does not duplicate a title already rendered above the body", () => {
    for (const reader of [panelReaderBody, guiReaderBody]) {
      expect(reader({ title: "Keep the header row." } as any, "Keep the header row.\n", 0)).toBe("")
      expect(reader({ title: "Keep the header row." } as any, "Keep the header row.\n\nAdditional detail", 0)).toBe(
        "Additional detail",
      )
    }
  })

  test("strips a raw Markdown title and preserves later pages", () => {
    for (const reader of [panelReaderBody, guiReaderBody]) {
      expect(reader({ title: "One" } as any, "# One\n\nRemember this", 0)).toBe("Remember this")
      expect(reader({ title: "One" } as any, "# One\n\nRemember this", 1)).toBe("# One\n\nRemember this")
    }
  })
})
