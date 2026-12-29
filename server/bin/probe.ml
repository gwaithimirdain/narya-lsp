(* Phase 0 probe.  Parses and executes a Narya file one command at a time, the way the server does
   for an editor, and prints one JSON object per command: its byte range in the file, the
   interactive instants before and after it, the diagnostics it produced, and the holes it created.

   With [--recheck-from K], after the first pass it undoes back to just before command K and
   re-executes commands K.. from their starting offsets, printing a second pass, so we can check that
   undo + replay reproduces the first pass. *)

open Narya_lsp

let usage = "probe [--recheck-from K] FILE.ny [-- NARYA-OPTION...]"
let print json = print_endline (Yojson.Safe.to_string json)

(* Narya runs its own executable, which is this one, to work out the fibrancy of a type theory that
   it has no precompiled one for.  Then this does that, and exits. *)
let () = Hott.child ()

let () =
  let recheck_from = ref None and file = ref None in
  let options = ref [] in
  Arg.parse
    [
      ( "--recheck-from",
        Arg.Int (fun k -> recheck_from := Some k),
        "K  Undo back to command K and replay" );
      ( "--",
        Arg.Rest (fun o -> options := o :: !options),
        "OPTIONS  Narya's own options for the type theory, as on a narya-prog-args line" );
    ]
    (fun f -> file := Some f)
    usage;
  let file =
    match !file with
    | Some f -> f
    | None ->
        Arg.usage [] usage;
        exit 2 in
  let content = In_channel.with_open_bin file In_channel.input_all in
  (* The start offset and preceding instant of each command in the first pass, in reverse. *)
  let starts = ref [] in
  let rec run ~pass from index =
    match Session.exec_at content from with
    | Eof -> print (`Assoc [ ("event", `String "eof"); ("pass", `Int pass) ])
    | Parse_error { diag; start } ->
        let at = Option.fold ~none:start ~some:fst diag.range in
        print
          (`Assoc
             [
               ("event", `String "parse_error");
               ("pass", `Int pass);
               ("start", `Int start);
               ("at", `Int at);
               ("diagnostic", Session.diag_json diag);
             ])
    | Command { start; stop; before; after; result } ->
        if pass = 1 then starts := (start, before) :: !starts;
        print
          (`Assoc
             ([
                ("event", `String "command");
                ("pass", `Int pass);
                ("index", `Int index);
                ("range", `List [ `Int start; `Int stop ]);
                ("text", `String (String.sub content start (stop - start)));
              ]
             @ Session.result_fields ~before ~after result));
        run ~pass stop (index + 1) in
  (* Run in the file's directory, as the editor starts the server there, so that imports resolve. *)
  Sys.chdir (Filename.dirname file);
  Result.iter_error failwith
  @@ Session.setup ~args:(List.rev !options)
  @@ fun () ->
  run ~pass:1 0 0;
  match !recheck_from with
  | None -> ()
  | Some k -> (
      match List.nth_opt (List.rev !starts) k with
      | None -> Printf.eprintf "probe: there is no command %d\n" k
      | Some (start, before) -> (
          match Session.undo_to before with
          | Ok () -> run ~pass:2 start k
          | Error msg -> Printf.eprintf "probe: %s\n" msg))
