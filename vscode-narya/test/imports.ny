{` Importing another file.  lib.ny defines A, a, id and a notation ★ for a.  Retract past the
   import and process again to see whether the import is undone and redone correctly. `}

import "lib"

echo id a

echo ★

def b : A ≔ id a

axiom B : Type
