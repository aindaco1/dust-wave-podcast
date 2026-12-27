import {describe, expect, it} from "vitest";
import {hasAdminRoleForShow, isGlobalAdmin, type AdminIdentity} from "../src/admin-auth";

describe("publishing scope", () => {
  const scoped: AdminIdentity = {id:"editor", roles:[
    {role:"admin", showId:"one"}, {role:"analyst", showId:null}
  ]};
  it("cannot combine an analyst grant and a show grant into global admin", () => {
    expect(isGlobalAdmin(scoped)).toBe(false);
    expect(hasAdminRoleForShow(scoped, ["super_admin","admin"], "one")).toBe(true);
    expect(hasAdminRoleForShow(scoped, ["super_admin","admin"], "two")).toBe(false);
  });
  it("reserves user management for super-admins", () => {
    const admin: AdminIdentity = {id:"editor",roles:[{role:"admin", showId:null}]};
    expect(isGlobalAdmin(admin)).toBe(true);
    expect(hasAdminRoleForShow(admin, ["super_admin"])).toBe(false);
    expect(isGlobalAdmin({id:"owner",roles:[{role:"super_admin",showId:null}]})).toBe(true);
  });
});
