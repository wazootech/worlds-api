import { expect, it } from "vitest";
import { statementComments } from "@/lib/embeddings/statement-comments";

const comments = (data: string) => [...statementComments(data)];

it.each([
  [
    "before, between and after statements",
    '#1\n<a> <b> "c" .\n#2\n#3\n_:a <b> 1.5 .\n#4',
    ["#1", "#2", "#3", "#4"],
  ],
  ["after a statement that ends in a label", "_:a.b <b> _:c.\n#1", ["#1"]],
  [
    "after a text with escapes",
    '<a> <b> "\\"\\\\" .\n#1\n<a> <b> "" .\n#2',
    ["#1", "#2"],
  ],
  ["after a quoted triple", "<< <a> <b> <c#d> >> <e> <f> .\n#1", ["#1"]],
  [
    "after an odd quote in a comment",
    "# it's\n<a> <b> <c> . # \"\n#1",
    ["# it's", "#1"],
  ],
  ["not on the line of a statement", "<a> <b> <c> . #1\n  #2", []],
  ["not inside a statement", "<a> <b>\n#1\n<c> .", []],
  ["not inside a text", '<a> <b> """.\n#1 "" \\"""\n#2""" .', []],
  ["not inside a text in single quotes", "<a> <b> '''.\n#1''' .", []],
  ["not in a text without an end", '<a> <b> """.\n#1', []],
])("finds comments %s", (_, data, expected) => {
  expect(comments(data)).toEqual(expected);
});
