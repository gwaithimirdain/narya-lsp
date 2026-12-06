{` Phase 0 probe example: ordinary commands, an echo, a type error, a hole,
   and a notation that changes how later commands parse. `}

axiom A : Type

axiom a : A

def id : A → A ≔ x ↦ x

echo id a

` This one is a type error: id is a function, not an element of A.
def bad : A ≔ id

def withhole : A → A ≔ ?

notation "★" ≔ a

def usesnotation : A ≔ id ★
