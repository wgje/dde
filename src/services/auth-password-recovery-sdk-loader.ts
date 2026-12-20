export type PasswordRecoveryCreateClient =
  typeof import('@supabase/supabase-js')['createClient'];

let createClientPromise: Promise<PasswordRecoveryCreateClient> | null = null;

export function loadPasswordRecoveryCreateClient(): Promise<PasswordRecoveryCreateClient> {
  if (!createClientPromise) {
    createClientPromise = import('@supabase/supabase-js')
      .then(module => module.createClient)
      .catch((error) => {
        createClientPromise = null;
        throw error;
      });
  }
  return createClientPromise;
}
