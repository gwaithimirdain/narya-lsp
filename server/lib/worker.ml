(* A worker: one Narya session, for one file, driven over stdin/stdout by the coordinator (see
   coordinator.ml), one JSON object per line each way.  One process cannot hold two independent
   interactive sessions, since Narya's interactive state is a single global timeline, so there is
   one worker per open file.

   Request:  {"id": N, "method": M, "params": {...}}
   Response: {"id": N, "result": {...}} or {"id": N, "error": "..."}

   Methods (all offsets are byte offsets):
   - exec {text?, from}: parse and execute the next command of the document starting at byte
     [from].  [text] replaces the document the worker holds; it can be left out when unchanged.
     The command's [range] runs from its first token to the end of its last one.  On a parse
     error, [start] is where the command that did not parse begins, and the error is already
     placed where it should be shown (see parse_errors.ml).
   - command {text}: run a complete command such as solve, split, echo or synth, as ProofGeneral
     does invisibly.
   - undo_to {instant}: undo back to the given instant.
   - goals {}: the goals of all open holes.
   - definition {name}: where the name under the cursor was defined: {member, places}.  For a
     constant or notation [member] is null and there is at most one place; for a constructor or a
     field [member] is {kind, name} and the places are where the types that have it were defined
     (see Session.definition).  A place is {file, range} in an imported file, or {instant_before,
     instant_after} for the command of the document that ran between those instants.
   - type_of {name}: the type of the constant with that name, as synth prints it: {type}, a string
     or null.
   - symbols {}: the constants in scope with their kinds: {symbols: {name: kind}}, where a kind is
     "data", "record", "function" or "axiom".
   - suggest {hole}: terms that would solve that hole, read off its goal and context:
     {suggestions: [{kind, term}]} (see Session.suggest).  Nothing of the attempts is left in the
     state.
   - search {hole, budget?}: the same, from a search through the constants in scope, for at most
     that many seconds of computation (see Session.search). *)

let respond (json : Yojson.Safe.t) =
  print_string (Yojson.Safe.to_string json);
  print_char '\n';
  flush stdout

let doc = ref ""
let goals_json () : Yojson.Safe.t = `List (List.map Session.diag_json (Session.goals ()))

let handle (req : Yojson.Safe.t) : Yojson.Safe.t =
  let open Yojson.Safe.Util in
  let params =
    match member "params" req with
    | `Null -> `Assoc []
    | p -> p in
  match req |> member "method" |> to_string with
  | "exec" -> (
      (match member "text" params with
      | `String t -> doc := t
      | _ -> ());
      let from = params |> member "from" |> to_int in
      if from < 0 || from > String.length !doc then failwith "exec: offset out of range";
      match Session.exec_at !doc from with
      | Eof -> `Assoc [ ("eof", `Bool true) ]
      | Parse_error { diag; start } ->
          `Assoc
            [
              ("eof", `Bool false);
              ("parse_error", Session.diag_json (Parse_errors.place !doc start diag));
              ("start", `Int start);
              ("goals", goals_json ());
            ]
      | Command { start; stop; before; after; result } ->
          (* With [keep], a command that failed is kept as failed (see Session.keep_failed), so
             that the commands after it can be processed: the instant after it is then a new
             one, although the command is not ok. *)
          let after =
            if result.ok || params |> member "keep" <> `Bool true then after
            else snd (Session.keep_failed (String.sub !doc start (stop - start))) in
          `Assoc
            ([ ("eof", `Bool false); ("range", `List [ `Int start; `Int stop ]) ]
            @ Session.result_fields ~before ~after result
            @ [ ("goals", goals_json ()) ]))
  | "command" -> (
      match Session.command (params |> member "text" |> to_string) with
      | Ok (before, after, result) ->
          `Assoc (Session.result_fields ~before ~after result @ [ ("goals", goals_json ()) ])
      | Error d ->
          `Assoc
            (Session.result_fields ~before:(Session.current_instant ())
               ~after:(Session.current_instant ())
               {
                 ok = false;
                 diags = [ d ];
                 output = "";
                 holes = [];
                 term_offset = 0;
                 parenthesized = false;
                 reformatted = "";
               }
            @ [ ("goals", goals_json ()) ]))
  | "undo_to" -> (
      match Session.undo_to (params |> member "instant" |> to_string) with
      | Ok () ->
          `Assoc [ ("instant", `String (Session.current_instant ())); ("goals", goals_json ()) ]
      | Error msg -> failwith msg)
  | "goals" -> `Assoc [ ("goals", goals_json ()) ]
  | "definition" ->
      let member, places = Session.definition (params |> member "name" |> to_string) in
      let place : Session.place -> Yojson.Safe.t = function
        | In_file (file, (s, e)) ->
            `Assoc [ ("file", `String file); ("range", `List [ `Int s; `Int e ]) ]
        | In_document { before; after } ->
            `Assoc [ ("instant_before", `String before); ("instant_after", `String after) ] in
      let named kind name = `Assoc [ ("kind", `String kind); ("name", `String name) ] in
      `Assoc
        [
          ( "member",
            match member with
            | Some (Constructor c) -> named "constructor" c
            | Some (Field f) -> named "field" f
            | None -> `Null );
          ("places", `List (List.map place places));
        ]
  | "type_of" ->
      `Assoc
        [
          ( "type",
            match Session.type_of (params |> member "name" |> to_string) with
            | Some t -> `String t
            | None -> `Null );
        ]
  | ("suggest" | "search") as which ->
      let hole = params |> member "hole" |> to_int in
      `Assoc
        [
          ( "suggestions",
            `List
              (List.map
                 (fun (s : Session.suggestion) ->
                   `Assoc [ ("kind", `String s.kind); ("term", `String s.term) ])
                 (if which = "search" then
                    Session.search ?budget:(params |> member "budget" |> to_number_option) hole
                  else Session.suggest hole)) );
        ]
  | "symbols" ->
      `Assoc
        [
          ( "symbols",
            `Assoc (List.map (fun (name, kind) -> (name, `String kind)) (Session.symbols ())) );
        ]
  | m -> failwith ("unknown method: " ^ m)

(* Answer every request with [handle], until stdin closes. *)
let serve (handle : Yojson.Safe.t -> Yojson.Safe.t) =
  let rec loop () =
    match In_channel.input_line stdin with
    | None -> ()
    | Some line ->
        let id = ref `Null in
        (try
           let req = Yojson.Safe.from_string line in
           id := Yojson.Safe.Util.member "id" req;
           respond (`Assoc [ ("id", !id); ("result", handle req) ])
         with
        | Failure msg -> respond (`Assoc [ ("id", !id); ("error", `String msg) ])
        | e -> respond (`Assoc [ ("id", !id); ("error", `String (Printexc.to_string e)) ]));
        loop () in
  loop ()

(* Serve requests until stdin closes.  [cwd] is the directory of the file being checked, so that
   its imports resolve, and [args] are Narya's options for its type theory.  If the options are not
   valid, every request fails with a message that says so: that reaches the user, which a worker
   that just exits would not. *)
let run ~args ~cwd =
  (* On Windows a channel in text mode writes a line's end as two characters. *)
  set_binary_mode_in stdin true;
  set_binary_mode_out stdout true;
  Option.iter Sys.chdir cwd;
  match Session.setup ~args (fun () -> serve handle) with
  | Ok () -> ()
  | Error msg ->
      serve (fun _ ->
          failwith
            (Printf.sprintf
               "Narya could not be started with the options [%s] (from the narya-prog-args line of the file, or the settings): %s."
               (String.concat " " args) msg))
