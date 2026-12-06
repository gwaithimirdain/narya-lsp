{` A small library for imports.ny to import. `}

axiom A : Type

axiom a : A

def id : A → A ≔ x ↦ x

` Not exported by a plain import "lib" (only definitions are), but visible after import.
notation "★" ≔ a
