import type { OrgChartNode } from '../../types';
import { NodeCard, type NodeTone, type TreeItem } from './OrgChart';

/** A tree of OrgChartNodes as TreeItems, with tone and person handler applied. */
export function nodeTree(node: OrgChartNode, tone: NodeTone, onPerson?: (contactId: string, name: string) => void): TreeItem {
  return {
    key: node.key,
    content: <NodeCard node={node} tone={tone} onPerson={onPerson} />,
    children: node.children.map((c) => nodeTree(c, 'plain', onPerson)),
  };
}
