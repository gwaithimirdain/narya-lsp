{` let and let rec inside a term, and sections, which give their definitions a common prefix.
   Adapted from Narya's test/black/letin.t, letrec.t and section.t. `}

def ℕ : Type ≔ data [ zero. | suc. (_ : ℕ) ]

{` A local definition, with its type given or synthesized. `}

def two : ℕ ≔ let one : ℕ ≔ 1 in suc. one

def two' : ℕ ≔ let one ≔ (1 : ℕ) in suc. one

def same : Id ℕ two two' ≔ refl two

{` A local recursive function. `}

def times (x y : ℕ) : ℕ ≔
  let rec plus : ℕ → ℕ → ℕ ≔ m n ↦ match n [
  | zero. ↦ m
  | suc. p ↦ suc. (plus m p)] in
  match y [ zero. ↦ zero. | suc. z ↦ plus (times x z) x ]

echo times 3 4

{` A hole under a let: its context shows the local definition with its value. `}

def four : ℕ ≔ let twice : ℕ → ℕ ≔ n ↦ times n 2 in ?

{` A section: each of its commands is processed, and undone, on its own. `}

section arith ≔

  def square (n : ℕ) : ℕ ≔ times n n

  echo square 3

end

{` From outside, its definitions have its name in front. `}

echo arith.square 4

{` Without the prefix the name is not in scope: an error. `}

echo square 4
