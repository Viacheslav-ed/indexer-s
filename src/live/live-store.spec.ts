import { addr } from '../../test/fixtures/chain';
import { packBalances, unpackBalances } from './live-store';

describe('packBalances', () => {
  it('packs natives, new addresses and token balances and reads them back', () => {
    const natives = [addr('alice'), addr('bob')];
    const fresh = [addr('bob')];
    const tokenBalances = [
      { address: addr('alice'), token: addr('token') },
      { address: addr('carol'), token: addr('other') },
    ];

    const packed = packBalances(natives, fresh, tokenBalances);

    expect(Buffer.from(packed, 'base64')).toHaveLength(8 + 7 * 20);
    expect(unpackBalances(packed)).toEqual({ natives, fresh, tokenBalances });
  });

  it('packs a block that touched nothing', () => {
    expect(unpackBalances(packBalances([], [], []))).toEqual({
      natives: [],
      fresh: [],
      tokenBalances: [],
    });
  });
});
