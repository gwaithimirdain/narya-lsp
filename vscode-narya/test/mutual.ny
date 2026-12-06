{` Mutual definitions: two families defined together with "and", and a proof about both.
   Adapted from Narya's test/black/mutual.t/even_odd_and.ny. `}

def ℕ : Type ≔ data [ zero. | suc. (_ : ℕ) ]

{` The two definitions are one command: it is processed, and undone, as a whole. `}

def even : ℕ → Type ≔ data [
| even_zero. : even zero.
| even_suc. : (n : ℕ) → odd n → even (suc. n) ]

and odd : ℕ → Type ≔ data [ odd_suc. : (n : ℕ) → even n → odd (suc. n) ]

def sum (A B : Type) : Type ≔ data [ inl. (a : A) | inr. (b : B) ]

{` A function defined by a matching lambda. `}

def even_or_odd_suc (n : ℕ)
  : sum (even n) (odd n) → sum (even (suc. n)) (odd (suc. n))
  ≔ [ inl. e ↦ inr. (odd_suc. n e) | inr. o ↦ inl. (even_suc. n o) ]

def all_even_or_odd (n : ℕ) : sum (even n) (odd n) ≔ match n [
| zero. ↦ inl. even_zero.
| suc. n ↦ even_or_odd_suc n (all_even_or_odd n)]

echo all_even_or_odd 3

{` Without "and", odd is not known yet where even uses it: an error. `}

def even' : ℕ → Type ≔ data [
| even_zero. : even' zero.
| even_suc. : (n : ℕ) → odd' n → even' (suc. n) ]
