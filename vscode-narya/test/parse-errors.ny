{` Parse errors (E0200), following the examples in Narya's list of error codes.  A parse error
   stops processing, so this file shows one error at a time: process the whole file, look at
   what is underlined, fix the command as its comment says, and process again to get to the
   next one. `}

axiom A : Type

axiom f : A → A

axiom x : A

` An extra token.  Narya reports the token itself, the second ")", and that is what is
` underlined.
` Fix: delete it.
echo f (x) )

` A missing token.  Narya reports the first token it could not use, which here is the "axiom"
` of the next command, three lines down.  That command is fine, so the incomplete command is
` underlined instead, and the message says where the parser stopped.
` Fix: close the parenthesis.
echo f (x

axiom y : A

` The same, with nothing after it: Narya reports the end of the file, and again the incomplete
` command is underlined.
` Fix: close the parenthesis.
echo f (f y
