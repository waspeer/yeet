// The one piece of three.js's TSL that client.ts uses (three ships no
// types; @types/three would be a large dependency for one function).
declare module "three/tsl" {
  export function vec4(x: number, y: number, z: number, w: number): unknown;
}
