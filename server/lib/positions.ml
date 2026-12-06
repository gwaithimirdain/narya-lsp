(* Narya reports positions as UTF-8 byte offsets; LSP wants a line and a character within it,
   counted in UTF-16 code units (the encoding every client supports, and the only one VS Code
   offers).  The two disagree as soon as a line contains a character like → or ≔. *)

(* A text with the byte offset at which each of its lines starts. *)
type index = { text : string; line_starts : int array }

let index (text : string) : index =
  let starts = ref [ 0 ] in
  String.iteri (fun i c -> if c = '\n' then starts := (i + 1) :: !starts) text;
  { text; line_starts = Array.of_list (List.rev !starts) }

(* The number of UTF-16 code units that bytes [a, b) of [text] take.  A character outside the Basic
   Multilingual Plane takes two; a malformed byte counts as one, as U+FFFD would. *)
let utf16_length (text : string) (a : int) (b : int) : int =
  let b = min b (String.length text) in
  let rec go i n =
    if i >= b then n
    else
      let d = String.get_utf_8_uchar text i in
      let units = if Uchar.to_int (Uchar.utf_decode_uchar d) > 0xFFFF then 2 else 1 in
      go (i + Uchar.utf_decode_length d) (n + units) in
  go (max a 0) 0

(* The line that contains byte [pos]: the last one that starts at or before it. *)
let line_of (idx : index) (pos : int) : int =
  let rec go lo hi =
    if lo >= hi then lo
    else
      let mid = (lo + hi + 1) / 2 in
      if idx.line_starts.(mid) <= pos then go mid hi else go lo (mid - 1) in
  go 0 (Array.length idx.line_starts - 1)

let position (idx : index) (pos : int) : Yojson.Safe.t =
  let pos = max 0 (min pos (String.length idx.text)) in
  let line = line_of idx pos in
  `Assoc
    [ ("line", `Int line); ("character", `Int (utf16_length idx.text idx.line_starts.(line) pos)) ]

let range (idx : index) ((s, e) : int * int) : Yojson.Safe.t =
  `Assoc [ ("start", position idx s); ("end", position idx e) ]
